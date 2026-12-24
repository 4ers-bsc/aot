import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  generateArena, collidesSolid, collidesFish, losBlocked, spawnForSeat, makeRng,
} from "../../shared/sim/arena.js";
import { MatchSimulation } from "../../shared/sim/engine.js";
import {
  PLAYER_HP, TICK_DT, WEAPONS, MAP_HALF, PROP_SCALE,
} from "../../shared/sim/constants.js";

const MATCH15 = "36f12291-b76b-4754-948d-57f4300f4919";

function inRiverLocal(arena, x, z) {
  const segs = arena.riverSegments;
  if (!segs || segs.length < 2) return false;
  const hw2 = arena.riverHalfW * arena.riverHalfW;
  for (let i = 0; i < segs.length - 1; i++) {
    const a = segs[i], b = segs[i + 1];
    const abx = b.x - a.x, abz = b.z - a.z;
    const len2 = abx * abx + abz * abz || 1e-6;
    let t = ((x - a.x) * abx + (z - a.z) * abz) / len2;
    t = Math.max(0, Math.min(1, t));
    const dx = x - (a.x + abx * t), dz = z - (a.z + abz * t);
    if (dx * dx + dz * dz <= hw2) return true;
  }
  return false;
}

// Replay of src/game.js generateMap() RNG, including visual-only river draws.
// Authoritative generateArena() must stay in lockstep with this stream or
// client LOS / spawn disagree with the match server and guns deal no damage.
function generateClientArena(seedStr) {
  const arena = { seed: String(seedStr || "demo"), solids: [], riverSegments: [], riverHalfW: 0 };
  const rng = makeRng(arena.seed);
  const hw = 7 + rng() * 5;
  arena.riverHalfW = hw;
  const limit = MAP_HALF - hw - 2;
  const horiz = rng() < 0.5;
  const clampLat = (v) => Math.max(-limit, Math.min(limit, v));
  const amp = limit * (0.4 + rng() * 0.35);
  const phase = rng() * Math.PI * 2;
  const bends = 0.7 + rng() * 0.7;
  const lat = (u) => clampLat(Math.sin(phase + u * Math.PI * bends) * amp);
  const c0 = lat(0), c1 = lat(0.25), c2 = lat(0.5), c3 = lat(0.75), c4 = lat(1);
  const wps = horiz
    ? [{ x: -MAP_HALF, z: c0 }, { x: -MAP_HALF * 0.5, z: c1 }, { x: 0, z: c2 }, { x: MAP_HALF * 0.5, z: c3 }, { x: MAP_HALF, z: c4 }]
    : [{ x: c0, z: -MAP_HALF }, { x: c1, z: -MAP_HALF * 0.5 }, { x: c2, z: 0 }, { x: c3, z: MAP_HALF * 0.5 }, { x: c4, z: MAP_HALF }];
  const sampledPts = [];
  for (let i = 0; i < wps.length - 1; i++) {
    const p0 = wps[Math.max(0, i - 1)], p1 = wps[i], p2 = wps[i + 1], p3 = wps[Math.min(wps.length - 1, i + 2)];
    const cp1x = p1.x + (p2.x - p0.x) / 6, cp1z = p1.z + (p2.z - p0.z) / 6;
    const cp2x = p2.x - (p3.x - p1.x) / 6, cp2z = p2.z - (p3.z - p1.z) / 6;
    for (let s = 0; s < 20; s++) {
      const t = s / 20, mt = 1 - t;
      sampledPts.push({
        x: mt * mt * mt * p1.x + 3 * mt * mt * t * cp1x + 3 * mt * t * t * cp2x + t * t * t * p2.x,
        z: mt * mt * mt * p1.z + 3 * mt * mt * t * cp1z + 3 * mt * t * t * cp2z + t * t * t * p2.z,
      });
    }
  }
  sampledPts.push(wps[wps.length - 1]);
  arena.riverSegments = sampledPts;

  for (let i = 0; i < 7; i++) { rng(); rng(); rng(); }
  for (let i = 0; i < 220; i++) { rng(); rng(); rng(); rng(); rng(); }

  for (let attempt = 0, count = 0; attempt < 80 && count < 5; attempt++) {
    const si = Math.floor(rng() * (wps.length - 1));
    const t = rng();
    const a = wps[si], b = wps[si + 1];
    const cx = a.x + (b.x - a.x) * t, cz = a.z + (b.z - a.z) * t;
    const fdx = b.x - a.x, fdz = b.z - a.z;
    const flen = Math.hypot(fdx, fdz) || 1;
    const off = (rng() * 2 - 1) * hw * 0.55;
    const bx = cx + (-fdz / flen) * off, bz = cz + (fdx / flen) * off;
    if (!inRiverLocal(arena, bx, bz)) continue;
    if (collidesSolid(arena, bx, bz, 2.2 * PROP_SCALE)) continue;
    const sz = (1.1 + rng() * 0.8) * PROP_SCALE;
    rng(); rng(); rng();
    arena.solids.push({ x: bx, z: bz, r: sz * 1.05 });
    count++;
  }

  const fishCount = 8 + Math.floor(rng() * 4);
  for (let i = 0; i < fishCount; i++) for (let k = 0; k < 7; k++) rng();
  for (let i = 0; i < 90; i++) { rng(); rng(); rng(); rng(); }

  let placed = 0;
  for (let attempt = 0; attempt < 110 * 8 && placed < 110; attempt++) {
    const i = 1 + Math.floor(rng() * (sampledPts.length - 1));
    const a = sampledPts[i - 1], b = sampledPts[i];
    const dx = b.x - a.x, dz = b.z - a.z, len = Math.hypot(dx, dz) || 1;
    const side = rng() < 0.5 ? 1 : -1;
    const d = hw + 0.3 + rng() * 1.6;
    const rx = b.x + (-dz / len) * d * side + (rng() * 2 - 1) * 0.5;
    const rz = b.z + (dx / len) * d * side + (rng() * 2 - 1) * 0.5;
    if (Math.abs(rx) > MAP_HALF - 1 || Math.abs(rz) > MAP_HALF - 1) continue;
    if (inRiverLocal(arena, rx, rz) || collidesSolid(arena, rx, rz, 0.3)) continue;
    rng(); rng(); rng(); rng(); rng();
    placed++;
  }
  let padCount = 0;
  for (let attempt = 0; attempt < 14 * 10 && padCount < 14; attempt++) {
    const sp = sampledPts[Math.floor(rng() * sampledPts.length)];
    const px = sp.x + (rng() * 2 - 1) * hw * 0.7;
    const pz = sp.z + (rng() * 2 - 1) * hw * 0.7;
    if (!inRiverLocal(arena, px, pz)) continue;
    if (Math.abs(px) > MAP_HALF - 1 || Math.abs(pz) > MAP_HALF - 1) continue;
    rng(); rng(); rng();
    padCount++;
  }

  const placeBank = (count, distMin, distMax, extraRng) => {
    let n = 0;
    for (let attempt = 0; attempt < count * 8 && n < count; attempt++) {
      const i = 1 + Math.floor(rng() * (sampledPts.length - 1));
      const a = sampledPts[i - 1], b = sampledPts[i];
      const dx = b.x - a.x, dz = b.z - a.z, len = Math.hypot(dx, dz) || 1;
      const side = rng() < 0.5 ? 1 : -1;
      const d = distMin + rng() * (distMax - distMin);
      const rx = b.x + (-dz / len) * d * side + (rng() * 2 - 1) * 0.45;
      const rz = b.z + (dx / len) * d * side + (rng() * 2 - 1) * 0.45;
      if (Math.abs(rx) > MAP_HALF - 1.2 || Math.abs(rz) > MAP_HALF - 1.2) continue;
      if (collidesSolid(arena, rx, rz, 0.35)) continue;
      for (let k = 0; k < extraRng; k++) rng();
      n++;
    }
  };
  placeBank(90, hw + 0.35, hw + 2.1, 5);
  placeBank(48, hw * 0.78, hw + 1.5, 5);
  placeBank(16, hw + 0.8, hw + 2.4, 5);
  placeBank(28, hw + 0.4, hw + 2.0, 4);

  const scatter = (count, adder, gap) => {
    let made = 0, tries = 0;
    while (made < count && tries < count * 40) {
      tries++;
      const x = (rng() * 2 - 1) * (MAP_HALF - 4);
      const z = (rng() * 2 - 1) * (MAP_HALF - 4);
      if (inRiverLocal(arena, x, z) || collidesSolid(arena, x, z, gap)) continue;
      adder(x, z);
      made++;
    }
  };
  scatter(18, (x, z) => {
    const sc = 0.68 + rng() * 0.66; rng();
    arena.solids.push({ x, z, r: 1.1 * sc * PROP_SCALE });
  }, 2.4 * PROP_SCALE);
  // Client/server addMountain evaluates every tier scale, then rotation.
  const addMountain = (tier) => (x, z) => {
    const tierScales = [0.48 + rng() * 0.22, 0.82 + rng() * 0.30, 1.40 + rng() * 0.45];
    const sc = tierScales[tier];
    rng();
    arena.solids.push({ x, z, r: 1.9 * sc * PROP_SCALE });
  };
  scatter(3, addMountain(0), 2.2 * PROP_SCALE);
  scatter(4, addMountain(1), 3.4 * PROP_SCALE);
  scatter(2, addMountain(2), 4.8 * PROP_SCALE);
  scatter(10, (x, z) => {
    const len = (2.6 + rng() * 2.6) * PROP_SCALE;
    rng();
    const ry = rng() * Math.PI;
    const dirX = Math.cos(ry), dirZ = -Math.sin(ry);
    const solidR = 0.42 * PROP_SCALE;
    const span = len / 2 - solidR * 0.5;
    const n = Math.max(2, Math.ceil(len / solidR));
    for (let i = 0; i < n; i++) {
      const t = (i / (n - 1)) * 2 - 1;
      arena.solids.push({ x: x + dirX * span * t, z: z + dirZ * span * t, r: solidR, low: true });
    }
  }, 1.4 * PROP_SCALE);
  return arena;
}

function duelAt(gap, opts = {}) {
  const sim = new MatchSimulation({
    matchId: opts.matchId || "gun-damage",
    seed: opts.seed || "gf-seed",
    durationSec: 300,
    maxPlayers: 2,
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

function firePulses(sim, b, { slot, pulses, ticks, hold = false }) {
  let seq = 0;
  const hits = [];
  for (let t = 0; t < ticks; t++) {
    sim.setInput("a", {
      seq: ++seq, slot, attack: hold || t < pulses, aimX: b.x, aimZ: b.z,
    });
    sim.step(TICK_DT);
    hits.push(...sim.drainEvents().filter((e) => e.type === "hit" && e.fromId === "a"));
  }
  return hits;
}

describe("client and server arenas share obstacle layout", () => {
  it("matches Match #15 solids, spawns, and spawn line of sight", () => {
    const server = generateArena(MATCH15);
    const client = generateClientArena(MATCH15);
    assert.equal(server.solids.length, client.solids.length);
    for (let i = 0; i < server.solids.length; i++) {
      assert.equal(server.solids[i].x, client.solids[i].x);
      assert.equal(server.solids[i].z, client.solids[i].z);
      assert.equal(server.solids[i].r, client.solids[i].r);
      assert.equal(!!server.solids[i].low, !!client.solids[i].low);
    }
    const s1 = spawnForSeat(server, MATCH15, 1);
    const s2 = spawnForSeat(server, MATCH15, 2);
    const c1 = spawnForSeat(client, MATCH15, 1);
    const c2 = spawnForSeat(client, MATCH15, 2);
    assert.equal(s1.x, c1.x); assert.equal(s1.z, c1.z);
    assert.equal(s2.x, c2.x); assert.equal(s2.z, c2.z);
    assert.equal(
      losBlocked(server, s1.x, s1.z, s2.x, s2.z),
      losBlocked(client, s1.x, s1.z, s2.x, s2.z),
    );
  });
});

describe("authoritative guns deal damage", () => {
  it("pistol hits from a 4-sample client attack pulse", () => {
    const { sim, b } = duelAt(10);
    const hits = firePulses(sim, b, { slot: 3, pulses: 4, ticks: 20 });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].weapon, "pistol");
    assert.ok(hits[0].dmg >= WEAPONS.pistol.atk - WEAPONS.pistol.atkVar);
    assert.ok(hits[0].dmg <= WEAPONS.pistol.atk + WEAPONS.pistol.atkVar);
    assert.equal(b.hp, PLAYER_HP - hits[0].dmg);
  });

  it("sniper hits after charge from a held attack", () => {
    const { sim, b } = duelAt(12);
    const ticks = Math.ceil((WEAPONS.sniper.chargeTime + 0.2) / TICK_DT) + 2;
    const hits = firePulses(sim, b, { slot: 4, pulses: ticks, ticks, hold: true });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].weapon, "sniper");
    assert.ok(hits[0].dmg >= WEAPONS.sniper.atk - WEAPONS.sniper.atkVar);
    assert.ok(hits[0].dmg <= WEAPONS.sniper.atk + WEAPONS.sniper.atkVar);
    assert.ok(b.hp < PLAYER_HP);
  });

  it("frag damages a fighter inside the blast", () => {
    const { sim, b } = duelAt(8);
    let seq = 0;
    sim.setInput("a", { seq: ++seq, slot: 1, attack: true, aimX: b.x, aimZ: b.z });
    sim.step(TICK_DT);
    for (let t = 0; t < 80; t++) {
      sim.setInput("a", { seq: ++seq, slot: 1, attack: false, aimX: b.x, aimZ: b.z });
      sim.step(TICK_DT);
    }
    const hits = sim.drainEvents().filter((e) => e.type === "hit" && e.weapon === "frag");
    assert.ok(b.hp < PLAYER_HP, "frag should damage the target");
    void hits;
  });

  it("Match #15 seed: pistol and sniper damage once fighters close into range", () => {
    for (const slot of [3, 4]) {
      const sim = new MatchSimulation({
        matchId: MATCH15, seed: MATCH15, durationSec: 300, maxPlayers: 2,
      });
      const a = sim.addPlayer({ id: "a", seat: 1 });
      const b = sim.addPlayer({ id: "b", seat: 2 });
      const w = slot === 3 ? WEAPONS.pistol : WEAPONS.sniper;
      // Close along the spawn axis until the shot is inside weapon range with
      // clear shared LOS, matching a live PvP approach on this map.
      const dx = b.x - a.x, dz = b.z - a.z;
      const dist = Math.hypot(dx, dz) || 1;
      const stand = Math.min(w.range - 1, 10);
      b.x = a.x + (dx / dist) * stand;
      b.z = a.z + (dz / dist) * stand;
      if (losBlocked(sim.arena, a.x, a.z, b.x, b.z) || collidesSolid(sim.arena, b.x, b.z, 0.7)) {
        const placed = duelAt(stand, { matchId: MATCH15, seed: MATCH15 });
        placed.sim.setInput("a", { seq: 1, slot, attack: true, aimX: placed.b.x, aimZ: placed.b.z });
        const ticks = slot === 4 ? 20 : 4;
        let n = 0;
        for (let t = 0; t < ticks; t++) {
          placed.sim.setInput("a", { seq: t + 1, slot, attack: true, aimX: placed.b.x, aimZ: placed.b.z });
          placed.sim.step(TICK_DT);
          n += placed.sim.drainEvents().filter((e) => e.type === "hit" && e.weapon === w.id).length;
        }
        assert.ok(n >= 1, `${w.id} should hit on Match #15 map`);
        assert.ok(placed.b.hp < PLAYER_HP);
        continue;
      }
      const ticks = slot === 4 ? 20 : 4;
      let n = 0;
      for (let t = 0; t < ticks; t++) {
        sim.setInput("a", { seq: t + 1, slot, attack: true, aimX: b.x, aimZ: b.z });
        sim.step(TICK_DT);
        n += sim.drainEvents().filter((e) => e.type === "hit" && e.weapon === w.id).length;
      }
      assert.ok(n >= 1, `${w.id} should hit on Match #15 map`);
      assert.ok(b.hp < PLAYER_HP);
    }
  });
});
