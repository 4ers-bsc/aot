import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { collidesSolid, collidesFish, losBlocked } from "../../shared/sim/arena.js";
import { MatchSimulation } from "../../shared/sim/engine.js";
import { TICK_DT, WEAPONS, PROTOCOL_VERSION } from "../../shared/sim/constants.js";

function duelAt(gap) {
  const sim = new MatchSimulation({
    matchId: "shot-events", seed: "shot-seed", durationSec: 300, maxPlayers: 2,
  });
  const a = sim.addPlayer({ id: "a", seat: 1 });
  const b = sim.addPlayer({ id: "b", seat: 2 });
  const clear = (x, z) => !collidesSolid(sim.arena, x, z, 0.7) && !collidesFish(sim.arena, x, z, 0.7, 0);
  outer: for (let x = -40; x <= 40 - gap; x += 1) for (let z = -40; z <= 40; z += 1) {
    let ok = true;
    for (let k = 0; k <= gap && ok; k += 0.5) ok = clear(x + k, z);
    if (ok && !losBlocked(sim.arena, x, z, x + gap, z)) {
      a.x = x; a.z = z; b.x = x + gap; b.z = z;
      break outer;
    }
  }
  return { sim, a, b };
}

function collectShots(sim, b, { slot, ticks, hold = false, pulses = 4 }) {
  const shots = [];
  for (let t = 0; t < ticks; t++) {
    sim.setInput("a", {
      seq: t + 1, slot, attack: hold || t < pulses, aimX: b.x, aimZ: b.z,
    });
    sim.step(TICK_DT);
    shots.push(...sim.drainEvents().filter((e) => e.type === "shot" && e.id === "a"));
  }
  return shots;
}

describe("authoritative shot events", () => {
  it("emits a pistol shot with attacker, weapon, origin and target", () => {
    const { sim, a, b } = duelAt(10);
    const shots = collectShots(sim, b, { slot: 3, ticks: 20, pulses: 4 });
    assert.equal(shots.length, 1);
    const s = shots[0];
    assert.equal(s.weapon, "pistol");
    assert.equal(s.id, "a");
    assert.equal(s.targetId, "b");
    assert.equal(typeof s.x, "number");
    assert.equal(typeof s.z, "number");
    assert.equal(typeof s.tx, "number");
    assert.equal(typeof s.tz, "number");
    assert.equal(typeof s.facing, "number");
    assert.ok(Math.hypot(s.x - a.x, s.z - a.z) < 1.5);
    assert.ok(Math.hypot(s.tx - b.x, s.tz - b.z) < 1.5);
  });

  it("emits a sniper shot after the charge completes", () => {
    const { sim, b } = duelAt(12);
    const ticks = Math.ceil((WEAPONS.sniper.chargeTime + 0.2) / TICK_DT) + 2;
    const shots = collectShots(sim, b, { slot: 4, ticks, hold: true, pulses: ticks });
    assert.equal(shots.length, 1);
    assert.equal(shots[0].weapon, "sniper");
    assert.equal(shots[0].id, "a");
    assert.equal(shots[0].targetId, "b");
    assert.equal(typeof shots[0].facing, "number");
  });

  it("exports PROTOCOL_VERSION = 2", () => {
    assert.equal(PROTOCOL_VERSION, 2);
  });
});
