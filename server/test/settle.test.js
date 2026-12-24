import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { PROTOCOL_VERSION } from "../../shared/sim/constants.js";

class FakeWS {
  constructor() { this.listeners = {}; this.sent = []; this.accepted = false; }
  accept() { this.accepted = true; }
  send(d) { this.sent.push(JSON.parse(d)); }
  close() { this.emit("close"); }
  addEventListener(t, fn) { (this.listeners[t] ||= []).push(fn); }
  emit(t, ev = {}) { for (const fn of this.listeners[t] || []) fn(ev); }
}
globalThis.WebSocketPair = class { constructor() { this.a = new FakeWS(); this.b = new FakeWS(); return [this.a, this.b]; } };

const { MatchRoom } = await import("../src/MatchRoom.js");

function fakeStorage() {
  const m = new Map();
  const alarms = [];
  return {
    m,
    alarms,
    deleted: false,
    async get(k) { return m.has(k) ? structuredClone(m.get(k)) : undefined; },
    async put(k, v) { m.set(k, structuredClone(v)); },
    async setAlarm(t) { alarms.push(t); },
    async deleteAll() { m.clear(); this.deleted = true; },
  };
}
function fakeCtx(storage = fakeStorage()) {
  return { storage, blockConcurrencyWhile: (fn) => fn() };
}

const MATCH = "33333333-3333-3333-3333-333333333333";
const roster2 = [
  { user_id: "a", seat: 1, display_name: "A" },
  { user_id: "b", seat: 2, display_name: "B" },
];

async function connect(room, req) {
  try { await room.fetch(req); }
  catch (e) { if (!(e instanceof RangeError && /200 to 599/.test(e.message))) throw e; }
}

function roomRequest({ userId, seat }) {
  return new Request("https://do/room", {
    headers: {
      "X-Match-Id": MATCH, "X-User-Id": userId, "X-Seat": String(seat),
      "X-Display-Name": userId, "X-Max-Players": "2",
      "X-Duration-Sec": "300", "X-Match-Status": "active",
      "X-Roster": JSON.stringify(roster2),
    },
  });
}

describe("MatchRoom welcome protocol", () => {
  it("includes protocolVersion on welcome", async () => {
    const room = new MatchRoom(fakeCtx(), {});
    await connect(room, roomRequest({ userId: "a", seat: 1 }));
    const welcome = room.sessions.get("a").ws.sent.find((m) => m.type === "welcome");
    assert.ok(welcome, "welcome sent");
    assert.equal(welcome.protocolVersion, PROTOCOL_VERSION);
    await room._teardown();
  });
});

describe("MatchRoom settlement lifecycle", { timeout: 15000 }, () => {
  const origFetch = globalThis.fetch;
  let settleCalls;
  let settleDelayMs;
  let settleImpl;

  beforeEach(() => {
    settleCalls = 0;
    settleDelayMs = 80;
    settleImpl = async () => {
      settleCalls += 1;
      await new Promise((r) => setTimeout(r, settleDelayMs));
      return Response.json({ ok: true, winner_id: "a" });
    };
    globalThis.fetch = async (url, opts) => {
      if (String(url).includes("settle_authoritative_match")) return settleImpl(url, opts);
      return origFetch(url, opts);
    };
  });
  afterEach(() => { globalThis.fetch = origFetch; });

  async function endedRoom() {
    const storage = fakeStorage();
    const room = new MatchRoom(fakeCtx(storage), {
      SUPABASE_URL: "https://sb.example",
      SUPABASE_SERVICE_ROLE_KEY: "k",
    });
    await connect(room, roomRequest({ userId: "a", seat: 1 }));
    await connect(room, roomRequest({ userId: "b", seat: 2 }));
    room.sim.ended = true;
    room.sim.winnerId = "a";
    room.sim.endReason = "last_standing";
    return { room, storage };
  }

  it("issues only one Supabase settle call while _tick and alarm overlap", async () => {
    const { room } = await endedRoom();
    room._tick();
    await Promise.all([room._settle(), room._settle(), room.alarm()]);
    const deadline = Date.now() + 2000;
    while (!room.settled && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(settleCalls, 1, `expected 1 settle call, got ${settleCalls}`);
    assert.equal(room.settled, true);
    await room._teardown();
  });

  it("tears down immediately after settle, skips alarm reschedule, and deletes storage", async () => {
    const { room, storage } = await endedRoom();
    assert.ok(room.tickTimer, "tick loop running before settle");
    storage.alarms.length = 0;
    await room._settle();
    assert.equal(room.settled, true);
    assert.equal(room.tickTimer, null, "20 Hz loop stopped");
    assert.equal(storage.deleted, true, "storage.deleteAll ran");
    const alarmsAfter = storage.alarms.length;
    await room.alarm();
    assert.equal(storage.alarms.length, alarmsAfter, "alarm does not reschedule after settled");
  });

  it("clears the settling lock after a transient failure so a later retry can run", async () => {
    settleDelayMs = 10;
    let n = 0;
    settleImpl = async () => {
      n += 1;
      settleCalls += 1;
      if (n === 1) throw new Error("transient");
      return Response.json({ ok: true });
    };
    const { room } = await endedRoom();
    await room._settle();
    // First _settle retries internally SETTLE_RETRIES times; force a full miss
    // by making every attempt throw, then confirm settling is released.
    room.settled = false;
    room.settling = false;
    settleImpl = async () => {
      settleCalls += 1;
      throw new Error("still down");
    };
    const before = settleCalls;
    await room._settle();
    assert.equal(room.settled, false);
    assert.equal(room.settling, false, "lock released after failed settlement");
    assert.ok(settleCalls > before);
    settleImpl = async () => {
      settleCalls += 1;
      return Response.json({ ok: true });
    };
    await room._settle();
    assert.equal(room.settled, true);
    await room._teardown();
  });
});
