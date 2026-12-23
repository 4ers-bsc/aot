import { MatchSimulation } from "../../shared/sim/engine.js";
import { TICK_MS, DISCONNECT_GRACE_SEC } from "../../shared/sim/constants.js";
import { assertMaxPlayers } from "../../shared/sim/rooms.js";

const INPUT_MIN_MS = 20;
const SETTLE_RETRIES = 4;

export class MatchRoom {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.sessions = new Map(); // userId -> { ws, lastInputAt }
    this.sim = null;
    this.matchId = null;
    this.tickTimer = null;
    this.settled = false;
    this.settleResult = null;
    this.roster = [];
  }

  async fetch(request) {
    const matchId = request.headers.get("X-Match-Id");
    const userId = request.headers.get("X-User-Id");
    const seat = Number(request.headers.get("X-Seat") || 1);
    const name = request.headers.get("X-Display-Name") || "Fighter";
    const maxPlayers = assertMaxPlayers(request.headers.get("X-Max-Players") || 2);
    const durationSec = Number(request.headers.get("X-Duration-Sec") || 300);
    try {
      this.roster = JSON.parse(request.headers.get("X-Roster") || "[]");
    } catch (_) {
      this.roster = [];
    }

    if (!this.sim) {
      this.matchId = matchId;
      this.sim = new MatchSimulation({
        matchId,
        seed: matchId,
        durationSec,
        maxPlayers,
      });
      for (const row of this.roster) {
        this.sim.addPlayer({ id: row.user_id, seat: row.seat, name: row.display_name });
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

    const rejoined = this.sim.reconnect(userId);
    if (!this.sim.players.has(userId)) {
      this.sim.addPlayer({ id: userId, seat, name });
    } else if (!rejoined && this.sim.players.get(userId)?.dead) {
      // Grace expired — stay eliminated; still allow spectating snapshots.
    }

    this.sessions.set(userId, { ws: server, lastInputAt: 0 });
    this._send(server, { type: "welcome", userId, snapshot: this.sim.snapshot() });
    this._ensureLoop();

    server.addEventListener("message", (evt) => this._onMessage(userId, evt.data));
    server.addEventListener("close", () => this._onClose(userId, server));
    server.addEventListener("error", () => this._onClose(userId, server));

    return new Response(null, { status: 101, webSocket: client });
  }

  _ensureLoop() {
    if (this.tickTimer) return;
    this.tickTimer = setInterval(() => this._tick(), TICK_MS);
    this.ctx.storage.setAlarm(Date.now() + 1000).catch(() => {});
  }

  async alarm() {
    if (this.sim && !this.sim.ended) this._ensureLoop();
    if (this.sim?.ended && !this.settled) await this._settle();
    if (this.sessions.size > 0 || (this.sim && !this.sim.ended)) {
      await this.ctx.storage.setAlarm(Date.now() + 1000);
    }
  }

  _tick() {
    if (!this.sim || this.sim.ended) {
      if (this.sim?.ended) this._settle().catch(() => {});
      return;
    }
    const snap = this.sim.step();
    const events = this.sim.drainEvents();
    this._broadcast({ type: "snapshot", snapshot: snap });
    for (const ev of events) this._broadcast({ type: "event", event: ev });
    if (this.sim.ended) this._settle().catch(() => {});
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
    if (now - sess.lastInputAt < INPUT_MIN_MS) return;
    sess.lastInputAt = now;
    this.sim.setInput(userId, msg);
  }

  _onClose(userId, ws) {
    const sess = this.sessions.get(userId);
    if (sess?.ws === ws) {
      this.sessions.delete(userId);
      this.sim?.disconnect(userId);
    }
    if (this.sessions.size === 0 && this.sim?.ended) {
      this._teardown();
    }
  }

  async _settle() {
    if (!this.sim?.ended || this.settled) return;
    const summary = this.sim.resultSummary();
    const winnerId = this.sim.winnerId;
    if (!winnerId) return;

    let lastErr = null;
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
        return;
      } catch (err) {
        lastErr = String(err?.message || err);
        await new Promise((r) => setTimeout(r, 250 * (i + 1)));
      }
    }
    this._broadcast({ type: "match_result", winnerId, summary, error: lastErr });
  }

  _broadcast(msg) {
    const raw = JSON.stringify(msg);
    for (const { ws } of this.sessions.values()) this._send(ws, raw, true);
  }

  _send(ws, msg, raw = false) {
    try { ws.send(raw ? msg : JSON.stringify(msg)); } catch (_) {}
  }

  _teardown() {
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
  }
}

export { DISCONNECT_GRACE_SEC };
