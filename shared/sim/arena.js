// Deterministic arena generation matching src/game.js: same mulberry32-style
// seed hash, river curve, obstacle radii, and RNG consumption order so server
// collision / line-of-sight agree with the client's rendered map.

import {
  MAP_HALF, MAP_WORLD, BODY_R, PROP_SCALE, FISH_BLOCK_R,
} from "./constants.js";

export function makeRng(seedStr) {
  const str = String(seedStr);
  let h = 1779033703 ^ str.length;
  for (let i = 0; i < str.length; i++) {
    h = Math.imul(h ^ str.charCodeAt(i), 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  let a = h >>> 0;
  const next = function () {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  // Expose the generator state so a running match can be persisted/restored.
  next.getState = () => a >>> 0;
  next.setState = (v) => { a = Number(v) >>> 0; };
  return next;
}

export function inRiver(arena, x, z) {
  const segs = arena.riverSegments;
  if (!segs || segs.length < 2) return false;
  const hw2 = arena.riverHalfW * arena.riverHalfW;
  for (let i = 0; i < segs.length - 1; i++) {
    const a = segs[i], b = segs[i + 1];
    const abx = b.x - a.x, abz = b.z - a.z;
    const len2 = abx * abx + abz * abz || 1e-6;
    let t = ((x - a.x) * abx + (z - a.z) * abz) / len2;
    t = Math.max(0, Math.min(1, t));
    const cx = a.x + abx * t, cz = a.z + abz * t;
    const dx = x - cx, dz = z - cz;
    if (dx * dx + dz * dz <= hw2) return true;
  }
  return false;
}

export function collidesSolid(arena, x, z, selfR) {
  for (const s of arena.solids) {
    const dx = x - s.x, dz = z - s.z, rr = s.r + selfR;
    if (dx * dx + dz * dz < rr * rr) return true;
  }
  return false;
}

export function fishPositions(arena, elapsedSec) {
  const out = [];
  const t = elapsedSec || 0;
  for (const F of arena.fish) {
    const dist = F.dist + F.speed * t;
    const p = posAt(arena, dist);
    const lat = Math.sin(t * 0.5 + F.latPhase) * F.lat;
    out.push({ x: p.x - p.dirz * lat, z: p.z + p.dirx * lat });
  }
  return out;
}

export function collidesFish(arena, x, z, selfR, elapsedSec) {
  const fishes = fishPositions(arena, elapsedSec);
  for (const F of fishes) {
    const dx = x - F.x, dz = z - F.z;
    const rr = FISH_BLOCK_R + selfR;
    if (dx * dx + dz * dz < rr * rr) return true;
  }
  return false;
}

export function losBlocked(arena, ax, az, bx, bz) {
  for (const s of arena.solids) {
    if (s.low) continue;
    const abx = bx - ax, abz = bz - az;
    const len2 = abx * abx + abz * abz || 1e-6;
    let t = ((s.x - ax) * abx + (s.z - az) * abz) / len2;
    t = Math.max(0, Math.min(1, t));
    const cx = ax + abx * t, cz = az + abz * t;
    const dx = s.x - cx, dz = s.z - cz;
    if (dx * dx + dz * dz < s.r * s.r) return true;
  }
  return false;
}

export function rayBlockHit(arena, ax, az, bx, bz) {
  const abx = bx - ax, abz = bz - az;
  const len = Math.hypot(abx, abz) || 1e-6;
  const dx = abx / len, dz = abz / len;
  let bestT = Infinity, hit = null;
  for (const s of arena.solids) {
    if (s.low) continue;
    const fx = ax - s.x, fz = az - s.z;
    const b = 2 * (fx * dx + fz * dz);
    const c = fx * fx + fz * fz - s.r * s.r;
    const disc = b * b - 4 * c;
    if (disc < 0) continue;
    const sq = Math.sqrt(disc);
    let t = (-b - sq) / 2;
    if (t < 0) t = (-b + sq) / 2;
    if (t < 0 || t > len) continue;
    if (t < bestT) { bestT = t; hit = s; }
  }
  if (!hit) return null;
  return { x: ax + dx * bestT, z: az + dz * bestT };
}

export function randomSpawn(arena, rng) {
  const rand = rng || Math.random.bind(Math);
  for (let i = 0; i < 80; i++) {
    const x = (rand() * 2 - 1) * (MAP_HALF - 3);
    const z = (rand() * 2 - 1) * (MAP_HALF - 3);
    if (!inRiver(arena, x, z) && !collidesSolid(arena, x, z, BODY_R + 0.4)) return { x, z };
  }
  return {
    x: (rand() * 2 - 1) * (MAP_HALF - 3),
    z: (rand() * 2 - 1) * (MAP_HALF - 3),
  };
}

export function spawnForSeat(arena, matchId, seat) {
  const seed = (matchId && seat != null) ? `${matchId}-spawn-${seat}` : null;
  return randomSpawn(arena, seed ? makeRng(seed) : makeRng(String(matchId || "spawn")));
}

function posAt(arena, dist) {
  const { sampledPts, cum, riverLen } = arena._river;
  let d = dist % riverLen; if (d < 0) d += riverLen;
  let i = 1;
  while (i < cum.length - 1 && cum[i] < d) i++;
  const a = sampledPts[i - 1], b = sampledPts[i];
  const seg = cum[i] - cum[i - 1] || 1e-6;
  const t = (d - cum[i - 1]) / seg;
  const dx = b.x - a.x, dz = b.z - a.z, len = Math.hypot(dx, dz) || 1;
  return { x: a.x + dx * t, z: a.z + dz * t, dirx: dx / len, dirz: dz / len };
}

function consumeRiverDecor(arena, rng, wps, hw, sampledPts) {
  const cum = [0];
  for (let i = 1; i < sampledPts.length; i++) {
    cum.push(cum[i - 1] + Math.hypot(
      sampledPts[i].x - sampledPts[i - 1].x,
      sampledPts[i].z - sampledPts[i - 1].z
    ));
  }
  const riverLen = cum[cum.length - 1] || 1;
  arena._river = { sampledPts, cum, riverLen };

  const fishCount = 8 + Math.floor(rng() * 4);
  for (let i = 0; i < fishCount; i++) {
    rng(); // colour
    arena.fish.push({
      dist: rng() * riverLen,
      speed: (2 + rng() * 2.2) * (rng() < 0.5 ? 1 : -1),
      lat: hw * (0.15 + rng() * 0.45),
      latPhase: rng() * Math.PI * 2,
      wigglePhase: rng() * Math.PI * 2,
    });
  }

  const MOTES = 90;
  for (let i = 0; i < MOTES; i++) {
    rng(); rng(); rng(); rng();
  }

  const REEDS = 110;
  let placed = 0;
  for (let attempt = 0; attempt < REEDS * 8 && placed < REEDS; attempt++) {
    const i = 1 + Math.floor(rng() * (sampledPts.length - 1));
    const a = sampledPts[i - 1], b = sampledPts[i];
    const dx = b.x - a.x, dz = b.z - a.z, len = Math.hypot(dx, dz) || 1;
    const side = rng() < 0.5 ? 1 : -1;
    const d = hw + 0.3 + rng() * 1.6;
    const rx = b.x + (-dz / len) * d * side + (rng() * 2 - 1) * 0.5;
    const rz = b.z + (dx / len) * d * side + (rng() * 2 - 1) * 0.5;
    if (Math.abs(rx) > MAP_HALF - 1 || Math.abs(rz) > MAP_HALF - 1) continue;
    if (inRiver(arena, rx, rz) || collidesSolid(arena, rx, rz, 0.3)) continue;
    rng(); rng(); rng(); rng(); rng();
    placed++;
  }

  const PADS = 14;
  let padCount = 0;
  for (let attempt = 0; attempt < PADS * 10 && padCount < PADS; attempt++) {
    const sp = sampledPts[Math.floor(rng() * sampledPts.length)];
    const px = sp.x + (rng() * 2 - 1) * hw * 0.7;
    const pz = sp.z + (rng() * 2 - 1) * hw * 0.7;
    if (!inRiver(arena, px, pz)) continue;
    if (Math.abs(px) > MAP_HALF - 1 || Math.abs(pz) > MAP_HALF - 1) continue;
    rng(); rng(); rng();
    padCount++;
  }

  // Client paints winter bank dressing after the lily pads: grass, stones,
  // rocks, twigs. Those props are visual only, but they consume the same
  // match RNG the browser uses, so skipping them shifts every later tree /
  // mountain / log and desyncs PvP line-of-sight.
  consumeBankDressing(arena, rng, hw, sampledPts);
}

// Mirrors src/game.js placeBank() draws. extraRng is the per-prop visual
// consume after a successful placement (rotation / scale / colour).
function consumeBankDressing(arena, rng, hw, sampledPts) {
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
  placeBank(90, hw + 0.35, hw + 2.1, 5); // frosted grass
  placeBank(48, hw * 0.78, hw + 1.5, 5); // wet stones
  placeBank(16, hw + 0.8, hw + 2.4, 5);  // rocky clumps
  placeBank(28, hw + 0.4, hw + 2.0, 4);  // snow-dusted twigs
}

function buildRiver(arena, rng) {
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

  let wps;
  if (horiz) {
    wps = [
      { x: -MAP_HALF, z: c0 },
      { x: -MAP_HALF * 0.5, z: c1 },
      { x: 0, z: c2 },
      { x: MAP_HALF * 0.5, z: c3 },
      { x: MAP_HALF, z: c4 },
    ];
  } else {
    wps = [
      { x: c0, z: -MAP_HALF },
      { x: c1, z: -MAP_HALF * 0.5 },
      { x: c2, z: 0 },
      { x: c3, z: MAP_HALF * 0.5 },
      { x: c4, z: MAP_HALF },
    ];
  }

  const STEPS = 20;
  const sampledPts = [];
  for (let i = 0; i < wps.length - 1; i++) {
    const p0 = wps[Math.max(0, i - 1)];
    const p1 = wps[i];
    const p2 = wps[i + 1];
    const p3 = wps[Math.min(wps.length - 1, i + 2)];
    const cp1x = p1.x + (p2.x - p0.x) / 6, cp1z = p1.z + (p2.z - p0.z) / 6;
    const cp2x = p2.x - (p3.x - p1.x) / 6, cp2z = p2.z - (p3.z - p1.z) / 6;
    for (let s = 0; s < STEPS; s++) {
      const t = s / STEPS, mt = 1 - t;
      sampledPts.push({
        x: mt * mt * mt * p1.x + 3 * mt * mt * t * cp1x + 3 * mt * t * t * cp2x + t * t * t * p2.x,
        z: mt * mt * mt * p1.z + 3 * mt * mt * t * cp1z + 3 * mt * t * t * cp2z + t * t * t * p2.z,
      });
    }
  }
  sampledPts.push(wps[wps.length - 1]);
  arena.riverSegments = sampledPts;

  // Browser buildRiver() paints a nebula overlay and 220 river stars before
  // placing boulders. Those draws are visual only, but they advance the same
  // seeded RNG. Skipping them made the authoritative map disagree with the
  // client's trees, so gun shots that looked clear were blocked (or never
  // sent) and PvP guns dealt no damage.
  for (let i = 0; i < 7; i++) { rng(); rng(); rng(); }
  for (let i = 0; i < 220; i++) { rng(); rng(); rng(); rng(); rng(); }

  for (let attempt = 0, count = 0; attempt < 80 && count < 5; attempt++) {
    const si = Math.floor(rng() * (wps.length - 1));
    const t = rng();
    const a = wps[si], b = wps[si + 1];
    const cx = a.x + (b.x - a.x) * t, cz = a.z + (b.z - a.z) * t;
    const fdx = b.x - a.x, fdz = b.z - a.z;
    const flen = Math.hypot(fdx, fdz) || 1;
    const perpX = -fdz / flen, perpZ = fdx / flen;
    const off = (rng() * 2 - 1) * hw * 0.55;
    const bx = cx + perpX * off, bz = cz + perpZ * off;
    if (!inRiver(arena, bx, bz)) continue;
    if (collidesSolid(arena, bx, bz, 2.2 * PROP_SCALE)) continue;
    const sz = (1.1 + rng() * 0.8) * PROP_SCALE;
    rng(); rng(); rng(); // boulder mesh rotations
    arena.solids.push({ x: bx, z: bz, r: sz * 1.05 });
    count++;
  }

  consumeRiverDecor(arena, rng, wps, hw, sampledPts);
}

function addTree(arena, x, z, rng) {
  const sc = 0.68 + rng() * 0.66;
  rng(); // foliage shade
  arena.solids.push({ x, z, r: 1.1 * sc * PROP_SCALE });
}

function addMountain(arena, x, z, rng, tier) {
  const tierScales = [0.48 + rng() * 0.22, 0.82 + rng() * 0.30, 1.40 + rng() * 0.45];
  const sc = tierScales[tier] ?? tierScales[1];
  rng(); // rotation
  arena.solids.push({ x, z, r: 1.9 * sc * PROP_SCALE });
}

function addFallenLog(arena, x, z, rng) {
  const len = (2.6 + rng() * 2.6) * PROP_SCALE;
  rng(); // thick
  const ry = rng() * Math.PI;
  const dirX = Math.cos(ry), dirZ = -Math.sin(ry);
  const solidR = 0.42 * PROP_SCALE;
  const span = len / 2 - solidR * 0.5;
  const count = Math.max(2, Math.ceil(len / solidR));
  for (let i = 0; i < count; i++) {
    const t = (i / (count - 1)) * 2 - 1;
    arena.solids.push({ x: x + dirX * span * t, z: z + dirZ * span * t, r: solidR, low: true });
  }
}

function addGrass(rng) {
  // Client addGrass: 5 draws per blade (ox, oz, h, colour, yaw) plus 6 more
  // when a wildflower is rolled. Grass is after combat solids, but keep the
  // stream aligned with the browser in case later generation starts using it.
  const count = 2 + Math.floor(rng() * 3);
  for (let i = 0; i < count; i++) { rng(); rng(); rng(); rng(); rng(); }
  if (rng() < 0.3) { rng(); rng(); rng(); rng(); rng(); rng(); }
}

export function generateArena(seedStr) {
  const arena = {
    seed: String(seedStr || "demo"),
    solids: [],
    riverSegments: [],
    riverHalfW: 0,
    fish: [],
    _river: { sampledPts: [], cum: [0], riverLen: 1 },
  };
  const rng = makeRng(arena.seed);
  buildRiver(arena, rng);

  const scatter = (count, adder, gap) => {
    let made = 0, tries = 0;
    while (made < count && tries < count * 40) {
      tries++;
      const x = (rng() * 2 - 1) * (MAP_HALF - 4);
      const z = (rng() * 2 - 1) * (MAP_HALF - 4);
      if (inRiver(arena, x, z) || collidesSolid(arena, x, z, gap)) continue;
      adder(x, z);
      made++;
    }
  };

  scatter(18, (x, z) => addTree(arena, x, z, rng), 2.4 * PROP_SCALE);
  scatter(3, (x, z) => addMountain(arena, x, z, rng, 0), 2.2 * PROP_SCALE);
  scatter(4, (x, z) => addMountain(arena, x, z, rng, 1), 3.4 * PROP_SCALE);
  scatter(2, (x, z) => addMountain(arena, x, z, rng, 2), 4.8 * PROP_SCALE);
  scatter(10, (x, z) => addFallenLog(arena, x, z, rng), 1.4 * PROP_SCALE);
  scatter(45, (x, z) => addGrass(rng), 0.6 * PROP_SCALE);

  return arena;
}

export function clampToMap(x, z) {
  const lim = MAP_HALF - 0.5;
  return {
    x: Math.max(-lim, Math.min(lim, x)),
    z: Math.max(-lim, Math.min(lim, z)),
  };
}

export { MAP_HALF, MAP_WORLD, BODY_R };
