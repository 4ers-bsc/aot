import { MatchSimulation, isValidSkin } from "../../shared/sim/engine.js";
import { TICK_MS, TICK_DT, DISCONNECT_GRACE_SEC, PROTOCOL_VERSION } from "../../shared/sim/constants.js";
import { assertMaxPlayers } from "../../shared/sim/rooms.js";

const INPUT_MIN_MS = 20;
const SETTLE_RETRIES = 4;
const PERSIST_EVERY_TICKS = 100; // ~5s at 20 Hz; connect / disconnect / match end still persist immediately
const STORAGE_KEY = "room";

// Supabase returns timestamptz as ISO-8601, normally with an offset. Treat a
// bare timestamp as UTC so the server clock matches the DB's started_at.
export function parseStartedAt(raw) {
  const s = String(raw || "").trim();
  if (!s) return null;
  const hasZone = /(Z|[+-]\d{2}(:?\d{2})?)$/i.test(s);
  const ms = Date.parse(hasZone ? s : `${s.replace(" ", "T")}Z`);
  return Number.isFinite(ms) ? ms : null;
}

export class MatchRoom {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.sessions = new Map(); // userId -> { ws, lastInputAt }
    this.sim = null;
    this.matchId = null;
    this.tickTimer = null;
    this.settled = false;
    this.settling = false;
    this.settleResult = null;
    this.roster = [];
    this.startedAtMs = null;
    this.lastPersistTick = 0;
    this.ready = null;
    // Restore a persisted room after a Durable Object restart / eviction.
    if (ctx?.storage?.get) {
      this.ready = ctx.blockConcurrencyWhile
        ? ctx.blockConcurrencyWhile(() => this._restore())
        : this._restore();
    }
  }

  async _restore() {
    try {
      const saved = await this.ctx.storage.get(STORAGE_KEY);
      if (!saved || this.sim) return;
      this.matchId = saved.matchId;
      this.sim = MatchSimulation.restore(saved.sim);
      this.startedAtMs = saved.startedAtMs ?? null;
      this.settled = !!saved.settled;
      this.roster = saved.roster || [];
      // No sockets survive a restart: everyone is disconnected as of the
      // saved clock, and the normal reconnect grace applies.
      for (const p of this.sim.players.values()) {
        if (p.connected) this.sim.disconnect(p.id);
      }
      this._syncClock();
      if (this.settled) {
        await this._teardown();
        return;
      }
      if (!this.sim.ended || !this.settled) {
        this._ensureLoop();
        await this.ctx.storage.setAlarm(Date.now() + 1000).catch(() => {});
      }
    } catch (err) {
      console.error("MatchRoom restore failed", err);
    }
  }

  async _persist() {
    if (this.settled || !this.sim || !this.ctx?.storage?.put) return;
    this.lastPersistTick = this.sim.tick;
    try {
      await this.ctx.storage.put(STORAGE_KEY, {
        matchId: this.matchId,
        sim: this.sim.serialize(),
        startedAtMs: this.startedAtMs,
        settled: this.settled,
        roster: this.roster,
      });
    } catch (err) {
      console.error("MatchRoom persist failed", err);
    }
  }

  // The match clock is anchored to matches.started_at (the same anchor the
  // client countdown uses), not to the first socket connection.
  _syncClock() {
    if (!this.sim || this.sim.ended || this.startedAtMs == null) return;
    const target = (Date.now() - this.startedAtMs) / 1000;
    if (target > this.sim.elapsed + TICK_DT) this.sim.advanceTo(target);
  }

  async fetch(request) {
    if (this.ready) await this.ready;
    const matchId = request.headers.get("X-Match-Id");
    const userId = request.headers.get("X-User-Id");
    const seat = Number(request.headers.get("X-Seat") || 1);
    const name = request.headers.get("X-Display-Name") || "Fighter";
    const connectSkin = request.headers.get("X-Skin");
    const maxPlayers = assertMaxPlayers(request.headers.get("X-Max-Players") || 2);
    const durationSec = Number(request.headers.get("X-Duration-Sec") || 300);
    const startedAtMs = parseStartedAt(request.headers.get("X-Started-At"));
    try {
      this.roster = JSON.parse(request.headers.get("X-Roster") || "[]");
    } catch (_) {
      this.roster = [];
    }

    if (!this.sim) {
      this.matchId = matchId;
      this.startedAtMs = startedAtMs;
      this.sim = new MatchSimulation({
        matchId,
        seed: matchId,
        durationSec,
        maxPlayers,
      });
      for (const row of this.roster) {
        this.sim.addPlayer({
          id: row.user_id, seat: row.seat, name: row.display_name, skin: row.skin,
        });
        // Seated players who have not connected yet are "awaiting connection",
        // not alive-and-connected.
        if (row.user_id !== userId) this.sim.markAwaitingConnection(row.user_id);
      }
    } else {
      if (this.startedAtMs == null && startedAtMs != null) {
        this.startedAtMs = startedAtMs;
      }
      // Rooms restored from storage (or seated before skins were wired) may
      // still be missing a valid skin. Fill from the latest roster lookup.
      for (const row of this.roster) {
        if (this.sim.players.has(row.user_id)) this.sim.setSkin(row.user_id, row.skin);
      }
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    server.accept();

    const existing = this.sessions.get(userId);
    if (existing?.ws) {
      try { existing.ws.close(4000, "replaced"); } catch (_) {}
    }

    this._syncClock();

    const rejoined = this.sim.reconnect(userId);
    const rosterSkin = this.roster.find((row) => row.user_id === userId)?.skin;
    const skin = isValidSkin(connectSkin) ? connectSkin : rosterSkin;
    if (!this.sim.players.has(userId)) {
      this.sim.addPlayer({ id: userId, seat, name, skin });
    } else {
      this.sim.setSkin(userId, skin);
      if (!rejoined && this.sim.players.get(userId)?.dead) {
        // Grace expired — stay eliminated; still allow spectating snapshots.
      }
    }

    this.sessions.set(userId, { ws: server, lastInputAt: 0, lastSlot: null });
    // Input sequence numbers restart at 1 for every new client connection
    // (page reload, or a reconnect after the retry budget ran out). Without
    // this reset the stale-sequence check would drop every input from the new
    // connection until its counter passed the old one.
    const seated = this.sim.players.get(userId);
    if (seated) seated.lastSeq = 0;
    this._send(server, {
      type: "welcome",
      userId,
      protocolVersion: PROTOCOL_VERSION,
      snapshot: this.sim.snapshot(),
    });
    if (!this.settled) this._ensureLoop();
    await this._persist();

    server.addEventListener("message", (evt) => this._onMessage(userId, evt.data));
    server.addEventListener("close", () => this._onClose(userId, server));
    server.addEventListener("error", () => this._onClose(userId, server));

    const headers = new Headers();
    const proto = request.headers.get("X-Selected-Protocol");
    if (proto) headers.set("Sec-WebSocket-Protocol", proto);
    return new Response(null, { status: 101, webSocket: client, headers });
  }

  _ensureLoop() {
    if (this.settled || this.tickTimer) return;
    this.tickTimer = setInterval(() => this._tick(), TICK_MS);
    this.ctx.storage.setAlarm(Date.now() + 1000).catch(() => {});
  }

  async alarm() {
    if (this.ready) await this.ready;
    if (this.settled) return;
    if (this.sim && !this.sim.ended) {
      this._syncClock();
      this._ensureLoop();
    }
    if (this.sim?.ended && !this.settled) await this._settle();
    if (this.settled) return;
    if (this.sessions.size > 0 || (this.sim && !this.sim.ended) || (this.sim?.ended && !this.settled)) {
      await this.ctx.storage.setAlarm(Date.now() + 1000);
    }
  }

  _tick() {
    if (this.settled) return;
    if (!this.sim || this.sim.ended) {
      if (this.sim?.ended && !this.settled) this._settle().catch(() => {});
      return;
    }
    const before = this.sim.tick;
    this._syncClock();
    if (!this.sim.ended && this.sim.tick === before) this.sim.step();
    const snap = this.sim.snapshot();
    const events = this.sim.drainEvents();
    // One WebSocket frame per tick: snapshot plus this tick's combat events.
    this._broadcast({ type: "snapshot", snapshot: snap, events });
    if (this.sim.ended) {
      this._persist().catch(() => {});
      this._settle().catch(() => {});
    } else if (this.sim.tick - this.lastPersistTick >= PERSIST_EVERY_TICKS) {
      this._persist().catch(() => {});
    }
  }

  _onMessage(userId, data) {
    let msg;
    try { msg = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data)); }
    catch (_) { return; }
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "ping") {
      const sess = this.sessions.get(userId);
      if (sess) this._send(sess.ws, { type: "pong", t: msg.t || Date.now() });
      return;
    }
    if (msg.type !== "input") return;
    const sess = this.sessions.get(userId);
    if (!sess) return;
    const now = Date.now();
    const slot = Number(msg.slot);
    const discrete = !!msg.attack || !!msg.dash
      || (Number.isFinite(slot) && sess.lastSlot != null && slot !== sess.lastSlot);
    // A regular 50 ms tick can land just before an immediate attack/dash/slot
    // flush. Dropping that packet would lose the discrete action, so accept it
    // even inside INPUT_MIN_MS. Non-discrete floods are still rate-limited.
    if (now - sess.lastInputAt < INPUT_MIN_MS && !discrete) return;
    sess.lastInputAt = now;
    if (Number.isFinite(slot)) sess.lastSlot = slot;
    this.sim.setInput(userId, msg);
  }

  _onClose(userId, ws) {
    const sess = this.sessions.get(userId);
    if (sess?.ws === ws) {
      this.sessions.delete(userId);
      this.sim?.disconnect(userId);
      this._persist().catch(() => {});
    }
    if (this.sessions.size === 0 && this.sim?.ended) {
      this._teardown().catch(() => {});
    }
  }

  async _settle() {
    if (!this.sim?.ended || this.settled || this.settling) return;
    const summary = this.sim.resultSummary();
    const winnerId = this.sim.winnerId;
    if (!winnerId) return;

    this.settling = true;
    let lastErr = null;
    try {
      for (let i = 0; i < SETTLE_RETRIES; i++) {
        try {
          const res = await fetch(
            `${this.env.SUPABASE_URL.replace(/\/$/, "")}/rest/v1/rpc/settle_authoritative_match`,
            {
              method: "POST",
              headers: {
                apikey: this.env.SUPABASE_SERVICE_ROLE_KEY,
                Authorization: `Bearer ${this.env.SUPABASE_SERVICE_ROLE_KEY}`,
                "Content-Type": "application/json",
                Prefer: "return=representation",
              },
              body: JSON.stringify({
                p_match_id: this.matchId,
                p_winner_id: winnerId,
                p_summary: summary,
              }),
            }
          );
          if (!res.ok) {
            lastErr = await res.text();
            await new Promise((r) => setTimeout(r, 250 * (i + 1)));
            continue;
          }
          const body = await res.json();
          this.settled = true;
          this.settleResult = body;
          this._broadcast({
            type: "match_result",
            winnerId,
            summary,
            settled: body,
          });
          await this._teardown();
          return;
        } catch (err) {
          lastErr = String(err?.message || err);
          await new Promise((r) => setTimeout(r, 250 * (i + 1)));
        }
      }
      this._broadcast({ type: "match_result", winnerId, summary, error: lastErr });
    } finally {
      if (!this.settled) this.settling = false;
    }
  }

  _broadcast(msg) {
    const raw = JSON.stringify(msg);
    for (const { ws } of this.sessions.values()) this._send(ws, raw, true);
  }

  _send(ws, msg, raw = false) {
    try { ws.send(raw ? msg : JSON.stringify(msg)); } catch (_) {}
  }

  async _teardown() {
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    if (this.settled && this.ctx?.storage?.deleteAll) {
      try { await this.ctx.storage.deleteAll(); }
      catch (err) { console.error("MatchRoom storage cleanup failed", err); }
    }
  }
}

export { DISCONNECT_GRACE_SEC, PERSIST_EVERY_TICKS, INPUT_MIN_MS };
