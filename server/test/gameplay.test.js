import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { collidesSolid, collidesFish, losBlocked } from "../../shared/sim/arena.js";
import { MatchSimulation } from "../../shared/sim/engine.js";
import { PLAYER_HP, TICK_DT, WEAPONS } from "../../shared/sim/constants.js";

// Find open ground where a and b can stand gap apart with clear line of sight.
function duelAt(gap, opts = {}) {
  const sim = new MatchSimulation({ matchId: "gameplay-fixes", seed: "gf-seed", durationSec: 300, maxPlayers: opts.maxPlayers ?? 2 });
  const a = sim.addPlayer({ id: "a", seat: 1 });
  const b = sim.addPlayer({ id: "b", seat: 2 });
  if (opts.third) sim.addPlayer({ id: "c", seat: 3 });
  const clear = (x, z) => !collidesSolid(sim.arena, x, z, 0.7) && !collidesFish(sim.arena, x, z, 0.7, 0);
  outer: for (let x = -40; x <= 40 - gap; x += 1) for (let z = -40; z <= 40; z += 1) {
    let ok = true;
    for (let k = 0; k <= gap && ok; k += 0.5) ok = clear(x + k, z);
    if (ok && !losBlocked(sim.arena, x, z, x + gap, z)) {
      a.x = x; a.z = z; b.x = x + gap; b.z = z;
      break outer;
    }
  }
  return { sim, a, b, c: sim.players.get("c") };
}

function hits(sim, weapon) {
  return sim.drainEvents().filter((e) => e.type === "hit" && (!weapon || e.weapon === weapon));
}

describe("sniper fires from a short client attack pulse", () => {
  it("hits when the client sends attack for only 4 samples (~200 ms)", () => {
    const { sim, b } = duelAt(10);
    let seq = 0, n = 0;
    for (let t = 0; t < 30; t++) {
      sim.setInput("a", { seq: ++seq, slot: 4, attack: t < 4, aimX: b.x, aimZ: b.z });
      sim.step(TICK_DT);
      n += hits(sim, "sniper").length;
    }
    assert.equal(n, 1);
    assert.ok(b.hp < PLAYER_HP);
  });

  it("hits when attack is held from the start of the charge", () => {
    const { sim, b } = duelAt(10);
    let seq = 0, n = 0;
    const ticks = Math.ceil((WEAPONS.sniper.chargeTime + 0.15) / TICK_DT) + 2;
    for (let t = 0; t < ticks; t++) {
      sim.setInput("a", { seq: ++seq, slot: 4, attack: true, aimX: b.x, aimZ: b.z });
      sim.step(TICK_DT);
      n += hits(sim, "sniper").length;
    }
    assert.equal(n, 1);
    assert.ok(b.hp < PLAYER_HP);
    n = 0;
    for (let t = 0; t < 10; t++) {
      sim.setInput("a", { seq: ++seq, slot: 4, attack: true, aimX: b.x, aimZ: b.z });
      sim.step(TICK_DT);
      n += hits(sim, "sniper").length;
    }
    assert.equal(n, 0, "sniper cannot fire again before its cooldown");
  });

  it("fires once per click and respects the sniper cooldown when held", () => {
    const { sim, b } = duelAt(10);
    let seq = 0, n = 0;
    for (let t = 0; t < 30; t++) {
      sim.setInput("a", { seq: ++seq, slot: 4, attack: t < 4, aimX: b.x, aimZ: b.z });
      sim.step(TICK_DT);
      n += hits(sim, "sniper").length;
    }
    assert.equal(n, 1, "one click = one shot");
    n = 0;
    const ticks = Math.round(5 / TICK_DT);
    for (let t = 0; t < ticks; t++) {
      sim.setInput("a", { seq: ++seq, slot: 4, attack: true, aimX: b.x, aimZ: b.z });
      sim.step(TICK_DT);
      n += hits(sim, "sniper").length;
    }
    assert.ok(n <= Math.ceil(5 / WEAPONS.sniper.cd) + 1, "shots " + n);
    assert.ok(n >= 2, "shots " + n);
  });

  it("a released charge still needs a target in range", () => {
    const { sim, b } = duelAt(10);
    let seq = 0, n = 0;
    sim.setInput("a", { seq: ++seq, slot: 4, attack: true, aimX: b.x, aimZ: b.z });
    sim.step(TICK_DT);
    b.x += 200;
    for (let t = 0; t < 20; t++) {
      sim.setInput("a", { seq: ++seq, slot: 4, attack: false, aimX: b.x, aimZ: b.z });
      sim.step(TICK_DT);
      n += hits(sim, "sniper").length;
    }
    assert.equal(n, 0);
  });

  it("does not fire when no attack was ever sent", () => {
    const { sim, b } = duelAt(10);
    let n = 0;
    for (let t = 0; t < 30; t++) { sim.step(TICK_DT); n += hits(sim, "sniper").length; }
    assert.equal(n, 0);
    assert.equal(b.hp, PLAYER_HP);
  });
});

describe("sword auto-attack", () => {
  it("swings without any attack input when an opponent is in range, once per cooldown", () => {
    const { sim, b } = duelAt(1.5);
    const swingTicks = [];
    for (let t = 1; t <= 60; t++) {
      sim.setInput("a", { seq: t, slot: 2, attack: false });
      sim.step(TICK_DT);
      if (hits(sim, "sword").some((h) => h.fromId === "a" && h.targetId === "b")) swingTicks.push(t);
    }
    assert.ok(swingTicks.length >= 4, "swings " + swingTicks.length);
    const cdTicks = Math.floor(WEAPONS.sword.cd / TICK_DT);
    for (let i = 1; i < swingTicks.length; i++) assert.ok(swingTicks[i] - swingTicks[i - 1] >= cdTicks, "cooldown");
    void b;
  });

  it("does not swing at an opponent out of range", () => {
    const { sim, b } = duelAt(6);
    for (let t = 1; t <= 40; t++) { sim.step(TICK_DT); }
    assert.equal(b.hp, PLAYER_HP);
  });

  it("does not auto-fire ranged weapons", () => {
    for (const slot of [3, 4]) {
      const { sim, b } = duelAt(10);
      for (let t = 1; t <= 60; t++) { sim.setInput("a", { seq: t, slot, attack: false }); sim.step(TICK_DT); }
      assert.equal(b.hp, PLAYER_HP, "slot " + slot);
    }
  });

  it("does not swing while dashing", () => {
    const { sim, a } = duelAt(1.5);
    sim.setInput("a", { seq: 1, slot: 2, dash: true, moveX: 0, moveZ: 0 });
    let during = 0;
    for (let t = 1; t <= 4; t++) {
      if (t > 1) sim.setInput("a", { seq: t, slot: 2, dash: false });
      sim.step(TICK_DT);
      if (a.dashLeft > 0) during += sim.drainEvents().filter((e) => e.type === "hit" && e.fromId === "a").length;
      else sim.drainEvents();
    }
    assert.equal(during, 0, "no swing during dash");
  });

  it("picks the nearest valid opponent", () => {
    const { sim, a, b, c } = duelAt(2.0, { maxPlayers: 5, third: true });
    c.x = a.x - 1.2; c.z = a.z;
    let ev = [];
    for (let t = 1; t <= 3 && !ev.length; t++) { sim.step(TICK_DT); ev = sim.drainEvents().filter((e) => e.type === "hit" && e.fromId === "a"); }
    assert.equal(ev.length, 1);
    assert.equal(ev[0].targetId, "c", "nearest opponent");
    void b;
  });

  it("does not stop movement", () => {
    const { sim, a } = duelAt(1.5);
    const z0 = a.z;
    for (let t = 1; t <= 10; t++) { sim.setInput("a", { seq: t, slot: 2, moveX: 0, moveZ: 1 }); sim.step(TICK_DT); }
    assert.ok(Math.abs(a.z - z0) > 2.5, "kept moving while auto-swinging");
  });
});

describe("snapshot reconciliation fields", () => {
  it("echoes the last processed input sequence and dash state", () => {
    const { sim } = duelAt(10);
    sim.setInput("a", { seq: 7, slot: 2 });
    sim.step(TICK_DT);
    const row = sim.snapshot().players.find((p) => p.id === "a");
    assert.equal(row.seq, 7);
    assert.equal(typeof row.dl, "number");
    sim.setInput("a", { seq: 3, slot: 2 });
    assert.equal(sim.snapshot().players.find((p) => p.id === "a").seq, 7);
  });
});
