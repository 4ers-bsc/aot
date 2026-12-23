import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { generateArena, collidesSolid, inRiver } from "../../shared/sim/arena.js";
import { MatchSimulation } from "../../shared/sim/engine.js";
import {
  PLAYER_HP, TICK_DT, DASH_COOLDOWN, DISCONNECT_GRACE_SEC,
  WEAPONS, ZONE_TICK_DAMAGE, isAllowedMaxPlayers, ROOMS_PER_MODE, PLAYER_CAP,
} from "../../shared/sim/constants.js";
import { assertMaxPlayers, roomsAtCapacity, roomLimitError } from "../../shared/sim/rooms.js";

function duel(opts = {}) {
  const sim = new MatchSimulation({
    matchId: "11111111-1111-1111-1111-111111111111",
    seed: opts.seed || "test-seed",
    durationSec: opts.durationSec ?? 300,
    maxPlayers: opts.maxPlayers ?? 2,
  });
  sim.addPlayer({ id: "a", seat: 1, name: "A" });
  sim.addPlayer({ id: "b", seat: 2, name: "B" });
  return sim;
}

function placeClear(sim, a, b) {
  // Park fighters on open ground away from solids when possible.
  sim.players.get("a").x = a.x; sim.players.get("a").z = a.z;
  sim.players.get("b").x = b.x; sim.players.get("b").z = b.z;
}

describe("arena generation", () => {
  it("is deterministic for the same seed", () => {
    const a = generateArena("match-abc");
    const b = generateArena("match-abc");
    assert.equal(a.solids.length, b.solids.length);
    assert.equal(a.riverHalfW, b.riverHalfW);
    assert.deepEqual(a.solids, b.solids);
    assert.deepEqual(a.riverSegments, b.riverSegments);
  });

  it("changes layout when the seed changes", () => {
    const a = generateArena("seed-one");
    const b = generateArena("seed-two");
    assert.notEqual(JSON.stringify(a.solids), JSON.stringify(b.solids));
  });
});

describe("movement and collision", () => {
  it("clamps fighters inside the map", () => {
    const sim = duel();
    const p = sim.players.get("a");
    p.x = 49.4; p.z = 0;
    sim.setInput("a", { moveX: 1, moveZ: 0, aimX: 60, aimZ: 0, slot: 2 });
    for (let i = 0; i < 40; i++) sim.step(TICK_DT);
    assert.ok(p.x <= 49.5 + 1e-6);
    assert.ok(p.x >= -49.5 - 1e-6);
  });

  it("does not walk through solids", () => {
    const sim = duel();
    const solid = sim.arena.solids.find((s) => !s.low);
    assert.ok(solid, "expected at least one blocking solid");
    const p = sim.players.get("a");
    p.x = solid.x - solid.r - 0.7;
    p.z = solid.z;
    sim.setInput("a", { moveX: 1, moveZ: 0, aimX: solid.x, aimZ: solid.z, slot: 2 });
    for (let i = 0; i < 30; i++) sim.step(TICK_DT);
    assert.equal(collidesSolid(sim.arena, p.x, p.z, 0.6), false);
  });
});

describe("weapons", () => {
  it("enforces sword cooldown and applies hit damage", () => {
    const sim = duel();
    placeClear(sim, { x: 0, z: 0 }, { x: 1.5, z: 0 });
    const b = sim.players.get("b");
    sim.setInput("a", { moveX: 0, moveZ: 0, aimX: 1.5, aimZ: 0, slot: 2, attack: true });
    sim.step(TICK_DT);
    const hpAfterFirst = b.hp;
    assert.ok(hpAfterFirst < PLAYER_HP);
    sim.step(TICK_DT);
    assert.equal(b.hp, hpAfterFirst, "second tick must wait for sword cooldown");
    const ticks = Math.ceil(WEAPONS.sword.cd / TICK_DT) + 1;
    for (let i = 0; i < ticks; i++) sim.step(TICK_DT);
    assert.ok(b.hp < hpAfterFirst);
  });
});

describe("grenade splash", () => {
  it("damages every fighter inside the blast radius, capped at victim HP", () => {
    const sim = new MatchSimulation({
      matchId: "22222222-2222-2222-2222-222222222222",
      seed: "nade-seed",
      durationSec: 300,
      maxPlayers: 5,
    });
    sim.addPlayer({ id: "a", seat: 1 });
    sim.addPlayer({ id: "b", seat: 2 });
    sim.addPlayer({ id: "c", seat: 3 });
    placeClear(sim, { x: 0, z: 0 }, { x: 2, z: 0 });
    sim.players.get("c").x = 2.4;
    sim.players.get("c").z = 0.2;
    sim.players.get("b").hp = 5;
    sim.setInput("a", { aimX: 2, aimZ: 0, slot: 1, attack: true });
    // Flight + fuse: up to ~0.5+ flight and 1.0 fuse. Step 4 seconds.
    for (let i = 0; i < 80; i++) sim.step(TICK_DT);
    const events = [];
    // Hits already applied during stepping; inspect HP.
    assert.ok(sim.players.get("b").hp < 5);
    assert.equal(sim.players.get("b").hp, 0);
    assert.ok(sim.players.get("c").hp < PLAYER_HP);
    void events;
  });
});

describe("dash", () => {
  it("respects the 3.5s dash cooldown", () => {
    const sim = duel();
    const p = sim.players.get("a");
    p.x = 0; p.z = 0;
    sim.setInput("a", { moveX: 1, moveZ: 0, dash: true, slot: 2, aimX: 10, aimZ: 0 });
    sim.step(TICK_DT);
    const x1 = p.x;
    assert.ok(x1 > 0.5, "dash should cover ground quickly");
    // Finish the dash burst, then try again while the 3.5s cooldown is still running.
    for (let i = 0; i < 6; i++) {
      sim.setInput("a", { moveX: 1, moveZ: 0, dash: false, slot: 2, aimX: 10, aimZ: 0 });
      sim.step(TICK_DT);
    }
    sim.setInput("a", { moveX: 1, moveZ: 0, dash: true, slot: 2, aimX: 10, aimZ: 0 });
    const before = p.x;
    sim.step(TICK_DT);
    const walked = p.x - before;
    assert.ok(walked < 0.5, "second dash during cooldown should be normal walk");
    const wait = Math.ceil(DASH_COOLDOWN / TICK_DT) + 2;
    for (let i = 0; i < wait; i++) {
      sim.setInput("a", { moveX: 0, moveZ: 0, dash: false, slot: 2, aimX: 10, aimZ: 0 });
      sim.step(TICK_DT);
    }
    const xBefore = p.x;
    sim.setInput("a", { moveX: 1, moveZ: 0, dash: true, slot: 2, aimX: 10, aimZ: 0 });
    sim.step(TICK_DT);
    assert.ok(p.x - xBefore > 0.5);
  });
});

describe("danger zone", () => {
  it("ticks damage on fighters outside the shrinking radius", () => {
    const sim = duel({ durationSec: 10 });
    const p = sim.players.get("a");
    p.x = 49; p.z = 49;
    sim.players.get("b").x = 0;
    sim.players.get("b").z = 0;
    // 10s match: the 120s shrink window covers the whole fight, so the rim is unsafe.
    for (let i = 0; i < 80; i++) sim.step(TICK_DT);
    assert.ok(p.hp <= PLAYER_HP - ZONE_TICK_DAMAGE);
    assert.equal(sim.players.get("b").hp, PLAYER_HP);
  });
});

describe("disconnect grace", () => {
  it("forfeits a fighter after 15s disconnected", () => {
    const sim = duel();
    sim.disconnect("b");
    const graceTicks = Math.ceil((DISCONNECT_GRACE_SEC - 0.2) / TICK_DT);
    for (let i = 0; i < graceTicks; i++) sim.step(TICK_DT);
    assert.equal(sim.players.get("b").dead, false);
    for (let i = 0; i < 10; i++) sim.step(TICK_DT);
    assert.equal(sim.players.get("b").dead, true);
    assert.equal(sim.ended, true);
    assert.equal(sim.winnerId, "a");
  });

  it("allows reconnect inside the grace window", () => {
    const sim = duel();
    sim.disconnect("b");
    for (let i = 0; i < 20; i++) sim.step(TICK_DT);
    assert.equal(sim.reconnect("b"), true);
    assert.equal(sim.players.get("b").connected, true);
    assert.equal(sim.players.get("b").dead, false);
  });
});

describe("winner resolution", () => {
  it("crowns the last fighter standing", () => {
    const sim = duel();
    sim.players.get("b").hp = 1;
    placeClear(sim, { x: 0, z: 0 }, { x: 1.4, z: 0 });
    sim.setInput("a", { aimX: 1.4, aimZ: 0, slot: 2, attack: true });
    for (let i = 0; i < 8; i++) sim.step(TICK_DT);
    assert.equal(sim.ended, true);
    assert.equal(sim.winnerId, "a");
  });

  it("uses HP then damage then id when the timer expires", () => {
    const sim = duel({ durationSec: 1 });
    sim.players.get("a").hp = 40;
    sim.players.get("b").hp = 55;
    sim.players.get("a").damageDealt = 90;
    sim.players.get("b").damageDealt = 10;
    for (let i = 0; i < 25; i++) sim.step(TICK_DT);
    assert.equal(sim.ended, true);
    assert.equal(sim.winnerId, "b");
  });
});

describe("2p / 5p modes and 20-room cap", () => {
  it("allows only 2-player and 5-player modes", () => {
    assert.equal(isAllowedMaxPlayers(2), true);
    assert.equal(isAllowedMaxPlayers(5), true);
    assert.equal(isAllowedMaxPlayers(10), false);
    assert.equal(isAllowedMaxPlayers(3), false);
    assert.throws(() => assertMaxPlayers(10), /2 or 5/);
    assert.equal(assertMaxPlayers(5), 5);
  });

  it("caps each mode at 20 open rooms and 140 players total", () => {
    assert.equal(ROOMS_PER_MODE, 20);
    assert.equal(PLAYER_CAP, 140);
    assert.equal(roomsAtCapacity(19), false);
    assert.equal(roomsAtCapacity(20), true);
    assert.match(roomLimitError(2), /20 2-player rooms/);
    assert.match(roomLimitError(5), /20 5-player rooms/);
  });

  it("rejects a 10-player simulation size by falling back to 2", () => {
    const sim = new MatchSimulation({ matchId: "x", maxPlayers: 10 });
    assert.equal(sim.maxPlayers, 2);
  });
});

describe("river helper", () => {
  it("reports river occupancy from generated geometry", () => {
    const arena = generateArena("river-seed");
    assert.ok(arena.riverSegments.length > 2);
    const mid = arena.riverSegments[Math.floor(arena.riverSegments.length / 2)];
    assert.equal(inRiver(arena, mid.x, mid.z), true);
  });
});
