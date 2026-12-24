import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { MatchSimulation } from "../../shared/sim/engine.js";
import { TICK_DT, DISCONNECT_GRACE_SEC, FISH_BLOCK_R } from "../../shared/sim/constants.js";
import { collidesSolid, collidesFish, losBlocked } from "../../shared/sim/arena.js";

// ---- Minimal Durable Object / WebSocket mocks for Node --------------------
class FakeWS {
  constructor() { this.listeners = {}; this.sent = []; this.accepted = false; }
  accept() { this.accepted = true; }
  send(d) { this.sent.push(JSON.parse(d)); }
  close() { this.emit("close"); }
  addEventListener(t, fn) { (this.listeners[t] ||= []).push(fn); }
  emit(t, ev = {}) { for (const fn of this.listeners[t] || []) fn(ev); }
}
globalThis.WebSocketPair = class { constructor() { this.a = new FakeWS(); this.b = new FakeWS(); return [this.a, this.b]; } };

const { MatchRoom, parseStartedAt } = await import("../src/MatchRoom.js");
const worker = (await import("../src/index.js")).default;

function fakeStorage() {
  const m = new Map();
  return {
    m,
    async get(k) { return m.has(k) ? structuredClone(m.get(k)) : undefined; },
    async put(k, v) { m.set(k, structuredClone(v)); },
    async setAlarm() {},
    async deleteAll() { m.clear(); },
  };
}
function fakeCtx(storage = fakeStorage()) {
  return { storage, blockConcurrencyWhile: (fn) => fn() };
}

const MATCH = "22222222-2222-2222-2222-222222222222";
// Node's Response rejects status 101 (Workers allow it), so swallow only that.
async function connect(room, req) {
  try { await room.fetch(req); }
  catch (e) { if (!(e instanceof RangeError && /200 to 599/.test(e.message))) throw e; }
}

function roomRequest({ userId, seat, roster, status = "active", startedAt = null, maxPlayers = 2, skin = null }) {
  const h = new Headers({
    "X-Match-Id": MATCH, "X-User-Id": userId, "X-Seat": String(seat),
    "X-Display-Name": userId, "X-Max-Players": String(maxPlayers),
    "X-Duration-Sec": "300", "X-Match-Status": status, "X-Roster": JSON.stringify(roster),
  });
  if (startedAt) h.set("X-Started-At", startedAt);
  if (skin != null) h.set("X-Skin", String(skin));
  return new Request("https://do/room", { headers: h });
}
const roster2 = [
  { user_id: "a", seat: 1, display_name: "A" },
  { user_id: "b", seat: 2, display_name: "B" },
];
const roster2Skins = [
  { user_id: "a", seat: 1, display_name: "A", skin: 2 },
  { user_id: "b", seat: 2, display_name: "B", skin: 4 },
];

function run(sim, secs) { for (let i = 0; i < Math.round(secs / TICK_DT); i++) sim.step(TICK_DT); }

describe("simulation: match must be fully seated before last-standing end", () => {
  it("does not crown a lone seated player", () => {
    const sim = new MatchSimulation({ matchId: MATCH, durationSec: 300, maxPlayers: 2 });
    sim.addPlayer({ id: "a", seat: 1 });
    sim.step(TICK_DT);
    assert.equal(sim.ended, false);
  });
  it("does not crown in a 5p match with only 3 seated", () => {
    const sim = new MatchSimulation({ matchId: MATCH, durationSec: 420, maxPlayers: 5 });
    for (const id of ["a", "b", "c"]) sim.addPlayer({ id, seat: 1 });
    sim.players.get("b").dead = true; sim.players.get("c").dead = true;
    sim.step(TICK_DT);
    assert.equal(sim.ended, false);
  });
});

describe("simulation: players who never connect", () => {
  it("are eliminated after the grace period from match start", () => {
    const sim = new MatchSimulation({ matchId: MATCH, durationSec: 300, maxPlayers: 2 });
    sim.addPlayer({ id: "a", seat: 1 });
    sim.addPlayer({ id: "b", seat: 2 });
    sim.markAwaitingConnection("b");
    assert.equal(sim.players.get("b").connected, false);
    run(sim, DISCONNECT_GRACE_SEC - 1);
    assert.equal(sim.players.get("b").dead, false);
    run(sim, 1.2);
    assert.equal(sim.players.get("b").dead, true);
    assert.equal(sim.ended, true);
    assert.equal(sim.winnerId, "a");
  });
  it("does not crown an absent player when the connected player dies early", () => {
    const sim = new MatchSimulation({ matchId: MATCH, durationSec: 300, maxPlayers: 2 });
    sim.addPlayer({ id: "a", seat: 1 });
    sim.addPlayer({ id: "b", seat: 2 });
    sim.markAwaitingConnection("b");
    sim.players.get("a").hp = 0; sim.players.get("a").dead = true; // e.g. own frag
    run(sim, 2);
    assert.equal(sim.ended, false, "absent b must not win while still in grace");
    run(sim, DISCONNECT_GRACE_SEC);
    assert.equal(sim.ended, true);
    assert.equal(sim.players.get("b").dead, true);
    assert.equal(sim.winnerId, "a", "the player who actually played ranks first");
  });

  it("can still join within the grace window", () => {
    const sim = new MatchSimulation({ matchId: MATCH, durationSec: 300, maxPlayers: 2 });
    sim.addPlayer({ id: "a", seat: 1 });
    sim.addPlayer({ id: "b", seat: 2 });
    sim.markAwaitingConnection("b");
    run(sim, 5);
    assert.equal(sim.reconnect("b"), true);
    run(sim, 20);
    assert.equal(sim.players.get("b").dead, false);
  });
  it("never win on timeout over someone who played", () => {
    const sim = new MatchSimulation({ matchId: MATCH, durationSec: 10, maxPlayers: 2 });
    sim.addPlayer({ id: "a", seat: 1 });
    sim.addPlayer({ id: "b", seat: 2 });
    const b = sim.players.get("b");
    // Simulate the reviewed scenario: absent b stays alive, a hurt itself.
    b.connected = false; b.disconnectedAt = null; b.everConnected = false;
    sim.players.get("a").hp = 40;
    run(sim, 10.1);
    assert.equal(sim.ended, true);
    assert.equal(sim.endReason, "timeout");
    assert.equal(sim.winnerId, "a");
  });
});

describe("simulation: persistence", () => {
  it("round-trips state including RNG", () => {
    const sim = new MatchSimulation({ matchId: MATCH, durationSec: 300, maxPlayers: 2 });
    sim.addPlayer({ id: "a", seat: 1 });
    sim.addPlayer({ id: "b", seat: 2 });
    run(sim, 3);
    sim.players.get("a").hp = 55;
    const saved = JSON.parse(JSON.stringify(sim.serialize()));
    const r = MatchSimulation.restore(saved);
    assert.equal(r.elapsed, sim.elapsed);
    assert.equal(r.players.get("a").hp, 55);
    assert.equal(r.rng(), sim.rng());
    assert.deepEqual(r.arena.solids, sim.arena.solids);
  });
  it("advanceTo moves the clock forward", () => {
    const sim = new MatchSimulation({ matchId: MATCH, durationSec: 300, maxPlayers: 2 });
    sim.addPlayer({ id: "a", seat: 1 });
    sim.addPlayer({ id: "b", seat: 2 });
    sim.advanceTo(30);
    assert.ok(Math.abs(sim.elapsed - 30) < TICK_DT * 1.5, `elapsed ${sim.elapsed}`);
    sim.advanceTo(200);
    assert.ok(sim.elapsed >= 200 - 1e-6);
  });
});

describe("fish blocking radius matches the client", () => {
  it("is 0.85 * 0.55", () => {
    assert.ok(Math.abs(FISH_BLOCK_R - 0.85 * 0.55) < 1e-12);
  });
});

describe("MatchRoom", { timeout: 10000 }, () => {
  it("roster players who have not connected start as awaiting connection", async () => {
    const room = new MatchRoom(fakeCtx(), {});
    await connect(room, roomRequest({ userId: "a", seat: 1, roster: roster2 }));
    assert.equal(room.sim.players.get("a").connected, true);
    assert.equal(room.sim.players.get("b").connected, false);
    assert.equal(room.sim.players.get("b").everConnected, false);
    room._teardown();
  });

  it("anchors the clock to started_at", async () => {
    const room = new MatchRoom(fakeCtx(), {});
    const startedAt = new Date(Date.now() - 10_000).toISOString();
    await connect(room, roomRequest({ userId: "a", seat: 1, roster: roster2, startedAt }));
    await connect(room, roomRequest({ userId: "b", seat: 2, roster: roster2, startedAt }));
    assert.ok(room.sim.elapsed >= 9.5, `elapsed ${room.sim.elapsed}`);
    // Without the anchor the clock would start near 0 at the first connection.
    assert.equal(room.sim.ended, false);
    room._teardown();
  });

  it("absent opponent is eliminated and the connected player wins", async () => {
    const room = new MatchRoom(fakeCtx(), {});
    const startedAt = new Date(Date.now() - (DISCONNECT_GRACE_SEC + 2) * 1000).toISOString();
    await connect(room, roomRequest({ userId: "a", seat: 1, roster: roster2, startedAt }));
    assert.equal(room.sim.players.get("b").dead, true);
    assert.equal(room.sim.ended, true);
    assert.equal(room.sim.winnerId, "a");
    room._teardown();
  });

  it("restores persisted state after a restart", async () => {
    const storage = fakeStorage();
    const room = new MatchRoom(fakeCtx(storage), {});
    await connect(room, roomRequest({ userId: "a", seat: 1, roster: roster2 }));
    await connect(room, roomRequest({ userId: "b", seat: 2, roster: roster2 }));
    room.sim.players.get("a").hp = 42;
    run(room.sim, 2);
    await room._persist();
    room._teardown();
    const elapsed = room.sim.elapsed;

    const room2 = new MatchRoom(fakeCtx(storage), {});
    await room2.ready;
    assert.ok(room2.sim, "restored");
    assert.equal(room2.sim.players.get("a").hp, 42);
    assert.ok(room2.sim.elapsed >= elapsed);
    assert.equal(room2.matchId, MATCH);
    // sockets did not survive: players are disconnected, grace running
    assert.equal(room2.sim.players.get("a").connected, false);
    room2._teardown();
  });

  it("stores roster skins and fills them on a later connect", async () => {
    const room = new MatchRoom(fakeCtx(), {});
    await connect(room, roomRequest({ userId: "a", seat: 1, roster: roster2Skins, skin: 2 }));
    assert.equal(room.sim.players.get("a").skin, 2);
    assert.equal(room.sim.players.get("b").skin, 4);
    const welcome = [...room.sessions.get("a").ws.sent].find((m) => m.type === "welcome");
    const skins = Object.fromEntries((welcome?.snapshot?.players || []).map((p) => [p.id, p.skin]));
    assert.equal(skins.a, 2);
    assert.equal(skins.b, 4);
    room._teardown();
  });

  it("updates a connecting player's skin from the X-Skin header", async () => {
    const room = new MatchRoom(fakeCtx(), {});
    await connect(room, roomRequest({ userId: "a", seat: 1, roster: roster2, skin: 3 }));
    assert.equal(room.sim.players.get("a").skin, 3);
    room._teardown();
  });

  it("bundles tick events on the snapshot message", async () => {
    const room = new MatchRoom(fakeCtx(), {});
    await connect(room, roomRequest({ userId: "a", seat: 1, roster: roster2 }));
    await connect(room, roomRequest({ userId: "b", seat: 2, roster: roster2 }));
    if (room.tickTimer) { clearInterval(room.tickTimer); room.tickTimer = null; }
    const a = room.sim.players.get("a");
    const b = room.sim.players.get("b");
    const clear = (x, z) => !collidesSolid(room.sim.arena, x, z, 0.7) && !collidesFish(room.sim.arena, x, z, 0.7, 0);
    outer: for (let x = -40; x <= 30; x += 1) for (let z = -40; z <= 40; z += 1) {
      let ok = true;
      for (let k = 0; k <= 10 && ok; k += 0.5) ok = clear(x + k, z);
      if (ok && !losBlocked(room.sim.arena, x, z, x + 10, z)) {
        a.x = x; a.z = z; b.x = x + 10; b.z = z;
        break outer;
      }
    }
    const ws = room.sessions.get("a").ws;
    ws.sent.length = 0;
    room.sim.setInput("a", { seq: 1, slot: 3, attack: true, aimX: b.x, aimZ: b.z });
    room._tick();
    const snaps = ws.sent.filter((m) => m.type === "snapshot");
    const standalone = ws.sent.filter((m) => m.type === "event");
    assert.ok(snaps.length >= 1, "snapshot broadcast");
    assert.equal(standalone.length, 0, "no standalone event frames");
    const shotSnap = snaps.find((m) => Array.isArray(m.events) && m.events.some((e) => e.type === "shot"));
    assert.ok(shotSnap, "shot event bundled on snapshot");
    assert.equal(shotSnap.snapshot.players.length, 2);
    room._teardown();
  });

  it("accepts a discrete attack packet that arrives inside INPUT_MIN_MS", async () => {
    const room = new MatchRoom(fakeCtx(), {});
    await connect(room, roomRequest({ userId: "a", seat: 1, roster: roster2 }));
    const sess = room.sessions.get("a");
    room._onMessage("a", JSON.stringify({ type: "input", seq: 1, slot: 3, attack: false, moveX: 1 }));
    room._onMessage("a", JSON.stringify({ type: "input", seq: 2, slot: 3, attack: true, aimX: 1, aimZ: 1 }));
    assert.equal(room.sim.players.get("a").input.attack, true);
    assert.equal(room.sim.players.get("a").lastSeq, 2);
    void sess;
    room._teardown();
  });

  it("persists on a ~5s cadence rather than every second", async () => {
    const storage = fakeStorage();
    let puts = 0;
    const origPut = storage.put.bind(storage);
    storage.put = async (k, v) => { puts += 1; return origPut(k, v); };
    const room = new MatchRoom(fakeCtx(storage), {});
    await connect(room, roomRequest({ userId: "a", seat: 1, roster: roster2 }));
    await connect(room, roomRequest({ userId: "b", seat: 2, roster: roster2 }));
    if (room.tickTimer) { clearInterval(room.tickTimer); room.tickTimer = null; }
    const putsAfterConnect = puts;
    for (let i = 0; i < 40; i++) room._tick();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(puts, putsAfterConnect, "40 ticks (~2s) should not persist again");
    for (let i = 0; i < 70; i++) room._tick();
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(puts > putsAfterConnect, "persist after ~100 ticks");
    room._teardown();
  });
});

describe("parseStartedAt", () => {
  it("treats zone-less timestamps as UTC", () => {
    assert.equal(parseStartedAt("2026-12-24T05:00:00"), Date.parse("2026-12-24T05:00:00Z"));
    assert.equal(parseStartedAt("2026-12-24 05:00:00+00"), Date.parse("2026-12-24T05:00:00Z"));
    assert.equal(parseStartedAt(""), null);
  });
});

// ---- Worker-level checks ---------------------------------------------------
describe("worker /room", () => {
  const calls = [];
  let matchStatus = "active";
  beforeEach(() => { calls.length = 0; });
  globalThis.fetch = async (url) => {
    const u = String(url);
    calls.push(u);
    if (u.includes("/auth/v1/user")) return Response.json({ id: "a" });
    if (u.includes("/rest/v1/matches?id=eq.")) {
      return Response.json([{ id: MATCH, status: matchStatus, max_players: 2, duration_seconds: 300, started_at: "2026-12-24T05:00:00+00:00" }]);
    }
    if (u.includes("/rest/v1/match_players")) return Response.json(roster2);
    if (u.includes("/rest/v1/profiles")) {
      return Response.json([
        { user_id: "a", skin_id: 2 },
        { user_id: "b", skin_id: 4 },
      ]);
    }
    if (u.includes("/rest/v1/matches?select=id")) return Response.json([]);
    return new Response("nope", { status: 404 });
  };
  const forwarded = [];
  const env = {
    SUPABASE_URL: "https://sb.example", SUPABASE_SERVICE_ROLE_KEY: "k",
    MATCH_ROOM: {
      idFromName: (n) => n,
      get: () => ({ fetch: async (req) => { forwarded.push(req); return new Response(null, { status: 200 }); } }),
    },
  };
  const wsReq = (path, headers = {}) => new Request(`https://ws.example${path}`, { headers: { Upgrade: "websocket", ...headers } });

  it("rejects connections while the match is waiting", async () => {
    matchStatus = "waiting";
    const res = await worker.fetch(wsReq(`/room/${MATCH}`, { "Sec-WebSocket-Protocol": "token.jwt-a" }), env);
    assert.equal(res.status, 409);
  });
  it("accepts subprotocol auth and forwards started_at", async () => {
    matchStatus = "active";
    const res = await worker.fetch(wsReq(`/room/${MATCH}`, { "Sec-WebSocket-Protocol": "token.jwt-a" }), env);
    assert.equal(res.status, 200);
    const f = forwarded.at(-1);
    assert.equal(f.headers.get("X-Started-At"), "2026-12-24T05:00:00+00:00");
    assert.equal(f.headers.get("X-Selected-Protocol"), "token.jwt-a");
    assert.equal(f.headers.get("X-Skin"), "2");
    const roster = JSON.parse(f.headers.get("X-Roster") || "[]");
    assert.equal(roster.find((r) => r.user_id === "a")?.skin, 2);
    assert.equal(roster.find((r) => r.user_id === "b")?.skin, 4);
    assert.ok(calls.some((u) => u.includes("/rest/v1/profiles?user_id=in.")));
  });
  it("still accepts the legacy query token during transition", async () => {
    matchStatus = "active";
    const res = await worker.fetch(wsReq(`/room/${MATCH}?token=jwt-a`), env);
    assert.equal(res.status, 200);
    const res2 = await worker.fetch(wsReq(`/room/${MATCH}?token=jwt-a`), { ...env, ALLOW_QUERY_TOKEN: "false" });
    assert.equal(res2.status, 401);
  });
});
