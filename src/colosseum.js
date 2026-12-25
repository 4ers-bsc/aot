// Ruined circular Roman Colosseum ringing the Gulag yard.
// Cosmetic only: sits outside the playable square (MAP_HALF) and the corner
// watchtowers, never feeds collision, and uses its own visual PRNG so the
// shared arena RNG sequence is untouched.
//
// Cost profile:
//   * cavea is weathered stone terrace ledges, plus stairs, rubble, piers,
//     curved arch rings, attic chunks, braziers and one snow-cap InstancedMesh;
//   * one extra seat-hugging etch mesh carries the crowned-ape inlay;
//   * no shadow casters, shared geometries/materials, fog disabled so the
//     outer rim still reads when the player enables distance fog;
//   * Lambert stone/snow/inlay so the cavea is vertex-lit instead of
//     evaluating every arena PointLight/SpotLight per pixel.
import * as THREE from "three";
import { buildEmblemEtchMesh, seatEmblemInk } from "./colosseumEmblem.js";

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const smooth = (a, b, x) => {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

// Camera sits on the +x/+z diagonal. Keep that hemisphere collapsed so tall
// foreground masonry never walls off the arena floor; the far rim stays high.
function caveaScale(ang) {
  const near = (Math.cos(ang) + Math.sin(ang)) / Math.SQRT2;
  return 1 - 0.78 * smooth(0.02, 0.82, near);
}

// Surviving monumental arc on the camera-background (-x/-z) diagonal.
function summitWeight(ang) {
  const far = -(Math.cos(ang) + Math.sin(ang)) / Math.SQRT2;
  return smooth(0.28, 0.9, far);
}

// Low-frequency lobes so ruin is clustered and asymmetric around the ring.
function sectorRuin(ang) {
  const n = 0.46 * Math.sin(ang * 2.0 + 0.35)
    + 0.34 * Math.sin(ang * 3.7 - 1.15)
    + 0.28 * Math.sin(ang * 7.1 + 2.05);
  return smooth(-0.2, 0.9, n);
}

function yawTowardCenter(x, z) {
  return Math.atan2(x, z) + Math.PI;
}

export const COLOSSEUM_INNER_R = 78.6;
export const COLOSSEUM_OUTER_R = 126.4;

export function buildColosseum({ mapHalf = 50, lowQuality = false } = {}) {
  const rand = mulberry32(0xc01a55e0);
  const group = new THREE.Group();
  group.name = "colosseum";

  const INNER_R = COLOSSEUM_INNER_R;
  const TIER_N = lowQuality ? 8 : 11;
  const SUMMIT_EXTRA = lowQuality ? 5 : 7;
  const TIER_MAX = TIER_N + SUMMIT_EXTRA;
  const TIER_D = 2.22;
  const TIER_H = 1.12;
  const AISLES = 12;
  const AISLE_HALF = 0.038;
  const SEG_W = lowQuality ? 2.7 : 2.15;
  const FACADE_BASE = INNER_R + TIER_N * TIER_D + 2.6;
  const facadeR = (ang) => FACADE_BASE + summitWeight(ang) * SUMMIT_EXTRA * TIER_D;
  const OUTER_R = Math.max(COLOSSEUM_OUTER_R, FACADE_BASE + SUMMIT_EXTRA * TIER_D + 3.4);
  const PLAZA_INNER = mapHalf + 3.4;
  const MAX_SPECTATORS = lowQuality ? 3200 : 7800;
  const CROWD_STEP = lowQuality ? 0.4 : 0.28;
  const SNOW_H = 0.07;

  // Vertex-lit Lambert: the towering cavea covers a huge fragment count, so
  // per-pixel PBR against every PointLight/SpotLight is wasted work. Albedo
  // and emissive are lifted slightly so Lambert stays as readable as the
  // previous Standard stone/snow under the night fill.
  // instanceColor stays exclusive to limestone (terraces) and snow — never
  // share those materials with meshes that have no instanceColor (r128).
  const limestoneMat = new THREE.MeshLambertMaterial({
    color: 0xffffff, fog: false,
    emissive: 0x2a2218, emissiveIntensity: 0.12,
  });
  const stoneMat = new THREE.MeshLambertMaterial({
    color: 0x6a6054, fog: false,
    emissive: 0x221c16, emissiveIntensity: 0.10,
  });
  const stoneDarkMat = new THREE.MeshLambertMaterial({
    color: 0x3a342e, fog: false,
    emissive: 0x14110e, emissiveIntensity: 0.06,
  });
  const travertineMat = new THREE.MeshLambertMaterial({
    color: 0x7c7060, fog: false,
    emissive: 0x241c14, emissiveIntensity: 0.09,
  });
  // Same cold night-snow as the watchtower caps / arena frost.
  const snowMat = new THREE.MeshLambertMaterial({
    color: 0xffffff, fog: false,
    emissive: 0x9aadc0, emissiveIntensity: 0.14,
  });
  const plazaSnowMat = new THREE.MeshLambertMaterial({
    color: 0xe6eef6, fog: false,
    emissive: 0x8ea0b4, emissiveIntensity: 0.08,
  });
  const brazierMat = new THREE.MeshLambertMaterial({
    color: 0xff7a32, emissive: 0xff5a18, emissiveIntensity: 1.45,
    fog: false,
  });

  const boxGeo = new THREE.BoxGeometry(1, 1, 1);
  const rubbleGeo = new THREE.DodecahedronGeometry(0.55, 0);
  const archGeo = new THREE.TorusGeometry(1, 0.2, 5, 11, Math.PI);
  const brazierGeo = new THREE.SphereGeometry(0.22, 6, 5);

  const dummy = new THREE.Object3D();
  const color = new THREE.Color();

  const plaza = new THREE.Mesh(
    new THREE.RingGeometry(PLAZA_INNER, INNER_R + 0.4, 72, 1),
    stoneDarkMat
  );
  plaza.rotation.x = -Math.PI / 2;
  plaza.position.y = -0.52;
  plaza.castShadow = false;
  plaza.receiveShadow = false;
  plaza.matrixAutoUpdate = false;
  plaza.updateMatrix();
  group.add(plaza);

  const plazaSnow = new THREE.Mesh(
    new THREE.RingGeometry(PLAZA_INNER + 0.15, INNER_R + 0.15, 72, 1),
    plazaSnowMat
  );
  plazaSnow.rotation.x = -Math.PI / 2;
  plazaSnow.position.y = -0.46;
  plazaSnow.castShadow = false;
  plazaSnow.receiveShadow = false;
  plazaSnow.matrixAutoUpdate = false;
  plazaSnow.updateMatrix();
  group.add(plazaSnow);

  const podium = new THREE.Mesh(
    new THREE.CylinderGeometry(INNER_R + 0.15, INNER_R + 0.55, 1.15, 72, 1, true),
    stoneMat
  );
  podium.position.y = 0.05;
  podium.castShadow = false;
  podium.receiveShadow = false;
  podium.matrixAutoUpdate = false;
  podium.updateMatrix();
  group.add(podium);

  const foundation = new THREE.Mesh(
    new THREE.RingGeometry(INNER_R - 0.2, INNER_R + TIER_MAX * TIER_D + 0.6, 72, 1),
    stoneDarkMat
  );
  foundation.rotation.x = -Math.PI / 2;
  foundation.position.y = -0.48;
  foundation.castShadow = false;
  foundation.receiveShadow = false;
  foundation.matrixAutoUpdate = false;
  foundation.updateMatrix();
  group.add(foundation);

  const terraceSlots = [];
  const stairSlots = [];
  const rubbleSlots = [];
  const parapetSlots = [];
  const snowSlots = [];
  const spectators = [];
  const standPads = [];

  const aisleAt = (ang) => {
    const step = (Math.PI * 2) / AISLES;
    let a = ((ang % step) + step) % step;
    if (a > step / 2) a -= step;
    return Math.abs(a) < AISLE_HALF;
  };

  const pushRubble = (x, y, z, s) => {
    rubbleSlots.push({
      x, y, z, s,
      rx: rand() * 0.7, ry: rand() * Math.PI, rz: rand() * 0.55,
    });
    if (s > 0.7) {
      snowSlots.push({
        x, y: y + s * 0.38, z,
        yaw: rand() * Math.PI,
        sx: s * 0.95, sy: 0.08 + rand() * 0.05, sz: s * 0.85,
        shade: 0.9 + rand() * 0.1,
      });
    }
  };

  const pushSnow = (x, y, z, yaw, sx, sy, sz) => {
    snowSlots.push({
      x, y, z, yaw, sx, sy, sz,
      shade: 0.88 + rand() * 0.12,
    });
  };

  for (let tier = 0; tier < TIER_MAX; tier++) {
    const rMid = INNER_R + (tier + 0.5) * TIER_D;
    const circ = Math.PI * 2 * rMid;
    const n = Math.max(28, Math.round(circ / SEG_W));
    for (let i = 0; i < n; i++) {
      const ang = (i / n) * Math.PI * 2 + (tier % 2) * (Math.PI / n);
      const summit = summitWeight(ang);
      if (tier >= TIER_N && summit < 0.42) continue;
      const scaleH = Math.max(caveaScale(ang), 0.62 + 0.55 * summit);
      const ruin = sectorRuin(ang) * (1 - 0.72 * summit);
      const x = Math.cos(ang) * rMid;
      const z = Math.sin(ang) * rMid;
      const yaw = yawTowardCenter(x, z);
      const yLedge = 0.12 + tier * TIER_H * scaleH;
      const bite = ruin > 0.58 && rand() < 0.42 + ruin * 0.4;
      const collapsed = bite || rand() < (0.03 + tier * 0.01 + (1 - scaleH) * 0.18 + ruin * 0.08);
      const arc = (Math.PI * 2 * rMid) / n;

      if (aisleAt(ang)) {
        stairSlots.push({
          x, y: yLedge * 0.5 + 0.06, z, yaw,
          sx: Math.min(1.15, arc * 0.7),
          sy: Math.max(0.2, yLedge + 0.18),
          sz: TIER_D * 0.94,
        });
        if (rand() > 0.35) {
          pushSnow(x, yLedge + 0.12, z, yaw, Math.min(1.05, arc * 0.62), 0.05, TIER_D * 0.7);
        }
        continue;
      }

      if (collapsed) {
        pushRubble(x + (rand() - 0.5) * 1.2, 0.08 + rand() * 0.28, z + (rand() - 0.5) * 1.2, 0.5 + rand() * 1.05);
        if (rand() < 0.5) {
          terraceSlots.push({
            x, y: yLedge + 0.1, z, yaw,
            sx: arc * (0.38 + rand() * 0.28),
            sy: 0.16 + rand() * 0.12,
            sz: TIER_D * (0.42 + rand() * 0.25),
            rx: (rand() - 0.5) * 0.28, rz: (rand() - 0.5) * 0.2,
            shade: 0.42 + rand() * 0.16,
          });
        }
        if (rand() < 0.45) {
          terraceSlots.push({
            x: x + (rand() - 0.5) * 1.4,
            y: yLedge * 0.35 + 0.2,
            z: z + (rand() - 0.5) * 1.4,
            yaw: yaw + (rand() - 0.5) * 0.8,
            sx: 0.7 + rand() * 0.9,
            sy: 0.28 + rand() * 0.35,
            sz: 0.55 + rand() * 0.5,
            rx: (rand() - 0.5) * 0.7, rz: (rand() - 0.5) * 0.55,
            shade: 0.4 + rand() * 0.18,
          });
        }
        continue;
      }

      const uneven = (rand() - 0.5) * 0.1;
      const h = 0.34 + scaleH * 0.1 + rand() * 0.06;
      const ink = seatEmblemInk(ang, tier, arc, rMid, TIER_MAX);
      terraceSlots.push({
        x, y: yLedge + h * 0.5 + uneven, z, yaw,
        sx: arc * 0.98,
        sy: h,
        sz: TIER_D * 0.9,
        rx: (rand() - 0.5) * 0.05,
        rz: (rand() - 0.5) * 0.04,
        shade: 0.58 + rand() * 0.28,
        ang, tier, rMid, arc, intact: true, ink,
      });
      // Keep the visual PRNG aligned: snow size/shade still consume rand()
      // even when the carved inlay replaces the cap on this seat.
      const snowSx = arc * (0.78 + rand() * 0.16);
      const snowSy = SNOW_H + rand() * 0.03;
      const snowSz = TIER_D * (0.62 + rand() * 0.18);
      if (ink) rand();
      else {
        pushSnow(
          x, yLedge + h + uneven + SNOW_H * 0.5, z, yaw,
          snowSx, snowSy, snowSz
        );
      }

      if (tier === 0 && scaleH > 0.42 && ruin < 0.7 && rand() > 0.28) {
        const py = 0.92 + rand() * 0.12;
        parapetSlots.push({
          x: Math.cos(ang) * (INNER_R + 0.28),
          y: py,
          z: Math.sin(ang) * (INNER_R + 0.28),
          yaw,
          sx: arc * 0.7, sy: 0.38 + rand() * 0.16, sz: 0.28,
        });
        pushSnow(
          Math.cos(ang) * (INNER_R + 0.28),
          py + 0.24,
          Math.sin(ang) * (INNER_R + 0.28),
          yaw, arc * 0.62, 0.07, 0.26
        );
      }

      standPads.push({
        ang, rMid, arc, standY: yLedge + h + uneven + SNOW_H,
      });
    }
  }

  // Consume the same placement RNG as 21b1d26 so ruin layout stays identical,
  // but do not instantiate any spectator figures.
  const placeCrowd = (pad, step, rowOff) => {
    const nPeople = Math.max(1, Math.round(pad.arc / step));
    let skip = 0;
    for (let p = 0; p < nPeople && spectators.length < MAX_SPECTATORS; p++) {
      if (skip > 0) { skip--; continue; }
      if (rand() < 0.06) { skip = rand() < 0.35 ? 1 : 0; continue; }
      const t = nPeople === 1 ? 0.5 : (p + 0.5) / nPeople;
      const a2 = pad.ang + (t - 0.5) * (pad.arc / pad.rMid);
      const jitterR = rowOff + (rand() - 0.5) * 0.1;
      const px = Math.cos(a2) * (pad.rMid + jitterR);
      const pz = Math.sin(a2) * (pad.rMid + jitterR);
      spectators.push({
        x: px,
        y: pad.standY,
        z: pz,
        yaw: yawTowardCenter(px, pz) + (rand() - 0.5) * 0.32,
        lean: (rand() - 0.5) * 0.26,
        hs: 0.84 + rand() * 0.34,
        phase: rand() * Math.PI * 2,
        shade: 0.48 + rand() * 0.4,
        eyes: rand() < 0.018,
      });
    }
  };
  standPads.forEach((pad) => {
    placeCrowd(pad, CROWD_STEP, -0.28);
    placeCrowd(pad, CROWD_STEP * 1.04, 0.3);
  });
  if (spectators.length < MAX_SPECTATORS) {
    standPads.forEach((pad) => placeCrowd(pad, CROWD_STEP * 0.78, 0.02));
  }

  const extraRubble = lowQuality ? 52 : 96;
  for (let i = 0; i < extraRubble; i++) {
    const ang = rand() * Math.PI * 2;
    const r = INNER_R - 1.6 + rand() * (TIER_MAX * TIER_D + 3.2);
    const spill = caveaScale(ang) < 0.55 || sectorRuin(ang) > 0.55 || rand() < 0.4;
    pushRubble(
      Math.cos(ang) * r,
      -0.3 + rand() * (spill ? 0.55 : 0.28),
      Math.sin(ang) * r,
      0.45 + rand() * 1.45
    );
  }

  const driftN = lowQuality ? 28 : 48;
  for (let i = 0; i < driftN; i++) {
    const ang = rand() * Math.PI * 2;
    const r = PLAZA_INNER + 1.2 + rand() * (INNER_R - PLAZA_INNER - 2.2);
    pushSnow(
      Math.cos(ang) * r, -0.4 + rand() * 0.05, Math.sin(ang) * r,
      rand() * Math.PI,
      1.6 + rand() * 3.4, 0.07 + rand() * 0.08, 1.1 + rand() * 2.2
    );
  }

  function fillInstanced(geo, mat, slots, write) {
    if (!slots.length) return null;
    const mesh = new THREE.InstancedMesh(geo, mat, slots.length);
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    mesh.frustumCulled = false;
    slots.forEach((slot, i) => write(slot, i, mesh));
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    group.add(mesh);
    return mesh;
  }

  const BAYS = lowQuality ? 32 : 44;
  const piers = [];
  const arches = [];
  const attic = [];
  for (let i = 0; i < BAYS; i++) {
    const ang = (i / BAYS) * Math.PI * 2;
    const summit = summitWeight(ang);
    const scaleH = Math.max(caveaScale(ang), 0.7 + 0.55 * summit);
    const ruin = sectorRuin(ang) * (1 - 0.78 * summit);
    const FACADE_R = facadeR(ang);
    const breach = summit < 0.45 && ruin > 0.72 && rand() < 0.62;
    const sheared = !breach && summit < 0.55 && (ruin > 0.48 || rand() < 0.16 + (1 - scaleH) * 0.28);
    const collapsed = breach || sheared || (summit < 0.4 && rand() < 0.1 + (1 - scaleH) * 0.3);
    if (breach) {
      if (rand() < 0.45) {
        piers.push({
          x: Math.cos(ang) * FACADE_R,
          y: 0.55,
          z: Math.sin(ang) * FACADE_R,
          yaw: ang,
          sx: 1.2, sy: 1.1 + rand() * 0.8, sz: 1.45,
          tilt: (rand() - 0.5) * 0.12,
        });
      }
      pushRubble(
        Math.cos(ang) * (FACADE_R - 1.2),
        0.15 + rand() * 0.4,
        Math.sin(ang) * (FACADE_R - 1.2),
        0.8 + rand() * 1.6
      );
      continue;
    }

    const levels = summit > 0.55
      ? (rand() < 0.22 ? 3 : 4)
      : collapsed ? 1 : scaleH > 0.72 && ruin < 0.4 ? 3 : scaleH > 0.42 ? 2 : 1;
    const pierH = (sheared ? 2.4 + rand() * 2.8 : 4.1 * levels + 1.6 + rand() * 1.4 + summit * 3.4) * (0.34 + 0.66 * scaleH);
    const x = Math.cos(ang) * FACADE_R;
    const z = Math.sin(ang) * FACADE_R;
    piers.push({
      x, y: pierH * 0.5 - 0.42, z,
      yaw: ang,
      sx: 1.35 + rand() * 0.25,
      sy: pierH,
      sz: 1.7 + rand() * 0.2,
      tilt: (rand() - 0.5) * (sheared ? 0.1 : 0.05),
    });
    pushSnow(x, pierH - 0.38, z, ang, 1.45, 0.09, 1.75);

    const ang2 = ((i + 1) / BAYS) * Math.PI * 2;
    const mid = ang + Math.PI / BAYS;
    const midR = facadeR(mid);
    const bayW = (Math.PI * 2 * midR) / BAYS;
    const archR = Math.min(1.55, bayW * 0.38);
    for (let lv = 0; lv < levels; lv++) {
      if (collapsed && rand() < 0.6) continue;
      if (rand() < 0.1 + ruin * 0.22 + (1 - scaleH) * 0.18) continue;
      const y = 1.55 + lv * 4.05 * (0.45 + 0.55 * scaleH);
      if (y + archR > pierH - 0.2) continue;
      const half = sheared && rand() < 0.55;
      arches.push({
        x: Math.cos(mid) * midR,
        y,
        z: Math.sin(mid) * midR,
        yaw: mid + Math.PI / 2,
        s: archR * (0.92 + rand() * 0.1),
        squash: half ? 0.55 + rand() * 0.18 : 0.92 + rand() * 0.12,
      });
      if (!half) {
        pushSnow(
          Math.cos(mid) * midR,
          y + archR * 0.92,
          Math.sin(mid) * midR,
          mid, archR * 1.15, 0.08, 0.42
        );
      }
    }

    if (!collapsed && rand() > 0.28) {
      const ay = pierH + 0.35 + rand() * 1.5 * scaleH;
      attic.push({
        x: x + (rand() - 0.5) * 0.4,
        y: ay,
        z: z + (rand() - 0.5) * 0.4,
        yaw: ang + (rand() - 0.5) * 0.25,
        sx: 1.3 + rand() * 1.6,
        sy: 0.7 + rand() * 2.1 * scaleH,
        sz: 0.85 + rand() * 0.5,
        rx: (rand() - 0.5) * 0.22,
        rz: (rand() - 0.5) * 0.2,
      });
      pushSnow(x, ay + 0.55 * scaleH, z, ang, 1.4, 0.08, 0.9);
    } else if (rand() < 0.75) {
      pushRubble(
        Math.cos(ang2) * (facadeR(ang2) - 1.1),
        0.2 + rand() * 0.5,
        Math.sin(ang2) * (facadeR(ang2) - 1.1),
        0.7 + rand() * 1.5
      );
    }
  }

  fillInstanced(boxGeo, limestoneMat, terraceSlots, (s, i, mesh) => {
    dummy.position.set(s.x, s.y, s.z);
    dummy.rotation.set(s.rx, s.yaw, s.rz);
    dummy.scale.set(s.sx, s.sy, s.sz);
    dummy.updateMatrix();
    mesh.setMatrixAt(i, dummy.matrix);
    if (s.ink === 1) {
      color.setRGB(0.62 + s.shade * 0.22, 0.44 + s.shade * 0.16, 0.14 + s.shade * 0.08);
    } else if (s.ink === 2) {
      color.setRGB(0.78 + s.shade * 0.16, 0.76 + s.shade * 0.16, 0.70 + s.shade * 0.14);
    } else {
      color.setRGB(s.shade * 0.92, s.shade * 0.84, s.shade * 0.7);
    }
    mesh.setColorAt(i, color);
  });

  fillInstanced(boxGeo, travertineMat, stairSlots, (s, i, mesh) => {
    dummy.position.set(s.x, s.y, s.z);
    dummy.rotation.set(0, s.yaw, 0);
    dummy.scale.set(s.sx, s.sy, s.sz);
    dummy.updateMatrix();
    mesh.setMatrixAt(i, dummy.matrix);
  });

  fillInstanced(rubbleGeo, stoneDarkMat, rubbleSlots, (s, i, mesh) => {
    dummy.position.set(s.x, s.y, s.z);
    dummy.rotation.set(s.rx, s.ry, s.rz);
    dummy.scale.setScalar(s.s);
    dummy.updateMatrix();
    mesh.setMatrixAt(i, dummy.matrix);
  });

  fillInstanced(boxGeo, stoneMat, parapetSlots, (s, i, mesh) => {
    dummy.position.set(s.x, s.y, s.z);
    dummy.rotation.set(0, s.yaw, 0);
    dummy.scale.set(s.sx, s.sy, s.sz);
    dummy.updateMatrix();
    mesh.setMatrixAt(i, dummy.matrix);
  });

  fillInstanced(boxGeo, travertineMat, piers, (s, i, mesh) => {
    dummy.position.set(s.x, s.y, s.z);
    dummy.rotation.set(0, s.yaw, s.tilt);
    dummy.scale.set(s.sx, s.sy, s.sz);
    dummy.updateMatrix();
    mesh.setMatrixAt(i, dummy.matrix);
  });
  fillInstanced(archGeo, stoneMat, arches, (s, i, mesh) => {
    dummy.position.set(s.x, s.y, s.z);
    dummy.rotation.set(0, s.yaw, 0);
    dummy.scale.set(s.s, s.s * s.squash, s.s);
    dummy.updateMatrix();
    mesh.setMatrixAt(i, dummy.matrix);
  });
  fillInstanced(boxGeo, stoneDarkMat, attic, (s, i, mesh) => {
    dummy.position.set(s.x, s.y, s.z);
    dummy.rotation.set(s.rx, s.yaw, s.rz);
    dummy.scale.set(s.sx, s.sy, s.sz);
    dummy.updateMatrix();
    mesh.setMatrixAt(i, dummy.matrix);
  });

  fillInstanced(boxGeo, snowMat, snowSlots, (s, i, mesh) => {
    dummy.position.set(s.x, s.y, s.z);
    dummy.rotation.set(0, s.yaw, 0);
    dummy.scale.set(s.sx, s.sy, s.sz);
    dummy.updateMatrix();
    mesh.setMatrixAt(i, dummy.matrix);
    mesh.setColorAt(i, color.setRGB(s.shade, s.shade * 1.01, Math.min(1, s.shade * 1.04)));
  });

  const emblemEtch = buildEmblemEtchMesh(terraceSlots, TIER_MAX);
  if (emblemEtch) group.add(emblemEtch);

  const brazierSlots = [];
  for (let i = 0; i < BAYS; i += lowQuality ? 5 : 3) {
    if (rand() < 0.32) continue;
    const ang = (i / BAYS) * Math.PI * 2;
    const scaleH = caveaScale(ang);
    if (scaleH < 0.4 || sectorRuin(ang) > 0.7) continue;
    brazierSlots.push({
      x: Math.cos(ang) * (facadeR(ang) - 0.9),
      y: 2.2 + 7.2 * scaleH + summitWeight(ang) * 4.5,
      z: Math.sin(ang) * (facadeR(ang) - 0.9),
    });
  }
  fillInstanced(brazierGeo, brazierMat, brazierSlots, (s, i, mesh) => {
    dummy.position.set(s.x, s.y, s.z);
    dummy.rotation.set(0, 0, 0);
    dummy.scale.setScalar(1);
    dummy.updateMatrix();
    mesh.setMatrixAt(i, dummy.matrix);
  });

  group.userData.update = (t) => {
    brazierMat.emissiveIntensity = 1.15 + 0.28 * Math.sin(t * 7.3);
  };
  group.userData.stats = {
    terraces: terraceSlots.length,
    stairs: stairSlots.length,
    rubble: rubbleSlots.length,
    snow: snowSlots.length,
    spectators: 0,
    baseTiers: TIER_N,
    summitTiers: TIER_MAX,
    piers: piers.length,
    arches: arches.length,
    etchQuads: emblemEtch ? emblemEtch.userData.quads : 0,
    drawCalls:
      4 +
      (terraceSlots.length ? 1 : 0) +
      (stairSlots.length ? 1 : 0) +
      (rubbleSlots.length ? 1 : 0) +
      (parapetSlots.length ? 1 : 0) +
      (piers.length ? 1 : 0) +
      (arches.length ? 1 : 0) +
      (attic.length ? 1 : 0) +
      (snowSlots.length ? 1 : 0) +
      (brazierSlots.length ? 1 : 0) +
      (emblemEtch ? 1 : 0),
    innerR: INNER_R,
    outerR: OUTER_R,
  };
  return group;
}
