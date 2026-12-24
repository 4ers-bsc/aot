// Ruined circular Colosseum / mega-amphitheatre ringing the Gulag yard.
// Cosmetic only: sits outside the playable square (MAP_HALF) and the corner
// watchtowers, never feeds collision, and uses its own visual PRNG so the
// shared arena RNG sequence is untouched.
//
// Cost profile:
//   * architecture is a handful of InstancedMeshes (seats, stairs, rubble,
//     rails, columns, lintels, facade chunks, braziers) plus two static rings;
//   * the crowd is exactly two InstancedMeshes (torso + head) — hundreds of
//     spectators, two draw calls;
//   * no shadow casters, shared geometries/materials, fog disabled so the
//     outer rim still reads when the player enables distance fog;
//   * per-frame crowd sway rewrites instance matrices in place (no allocs).
import * as THREE from "three";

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
  return 1 - 0.76 * smooth(0.02, 0.82, near);
}

function yawTowardCenter(x, z) {
  return Math.atan2(x, z) + Math.PI;
}

export const COLOSSEUM_INNER_R = 78.6;
export const COLOSSEUM_OUTER_R = 108.5;

export function buildColosseum({ mapHalf = 50, lowQuality = false } = {}) {
  const rand = mulberry32(0xc01a55e0);
  const group = new THREE.Group();
  group.name = "colosseum";

  const INNER_R = COLOSSEUM_INNER_R;
  const TIER_N = lowQuality ? 7 : 10;
  const TIER_D = 2.28;
  const TIER_H = 1.18;
  const AISLES = 12;
  const AISLE_HALF = 0.055; // radians
  const SEAT_W = lowQuality ? 1.42 : 1.18;
  const FACADE_R = INNER_R + TIER_N * TIER_D + 2.4;
  const OUTER_R = Math.max(COLOSSEUM_OUTER_R, FACADE_R + 3.2);
  const PLAZA_INNER = mapHalf + 3.4;
  const MAX_SPECTATORS = lowQuality ? 380 : 760;

  const stoneMat = new THREE.MeshStandardMaterial({
    color: 0x3a3834, roughness: 0.94, metalness: 0.06, fog: false,
    emissive: 0x1a120c, emissiveIntensity: 0.08,
  });
  const stoneDarkMat = new THREE.MeshStandardMaterial({
    color: 0x242220, roughness: 0.96, metalness: 0.04, fog: false,
  });
  const concreteMat = new THREE.MeshStandardMaterial({
    color: 0x4a4742, roughness: 0.9, metalness: 0.08, fog: false,
    emissive: 0x14110e, emissiveIntensity: 0.06,
  });
  // White base so per-seat instance colours read true (instanceColor multiplies).
  const seatMat = new THREE.MeshStandardMaterial({
    color: 0xffffff, roughness: 0.9, metalness: 0.08, fog: false,
    emissive: 0x14110e, emissiveIntensity: 0.06,
  });
  const rustMat = new THREE.MeshStandardMaterial({
    color: 0x5a3a28, roughness: 0.62, metalness: 0.55, fog: false,
  });
  const crowdMat = new THREE.MeshStandardMaterial({
    color: 0xffffff, roughness: 0.92, metalness: 0.02, fog: false,
    emissive: 0x1a1410, emissiveIntensity: 0.12,
  });
  const eyeMat = new THREE.MeshBasicMaterial({
    color: 0xc45a28, fog: false, transparent: true, opacity: 0.55,
  });
  const brazierMat = new THREE.MeshStandardMaterial({
    color: 0xff7a32, emissive: 0xff5a18, emissiveIntensity: 1.35,
    roughness: 0.4, metalness: 0.1, fog: false,
  });

  const boxGeo = new THREE.BoxGeometry(1, 1, 1);
  const rubbleGeo = new THREE.DodecahedronGeometry(0.55, 0);
  const columnGeo = new THREE.CylinderGeometry(0.42, 0.5, 1, 6);
  const torsoGeo = new THREE.CylinderGeometry(0.22, 0.3, 0.72, 5);
  const headGeo = new THREE.SphereGeometry(0.2, 5, 4);
  const eyeGeo = new THREE.SphereGeometry(0.035, 4, 3);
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
    new THREE.RingGeometry(INNER_R - 0.2, INNER_R + TIER_N * TIER_D + 0.6, 72, 1),
    stoneDarkMat
  );
  foundation.rotation.x = -Math.PI / 2;
  foundation.position.y = -0.48;
  foundation.castShadow = false;
  foundation.receiveShadow = false;
  foundation.matrixAutoUpdate = false;
  foundation.updateMatrix();
  group.add(foundation);

  const seatSlots = [];
  const stairSlots = [];
  const rubbleSlots = [];
  const railSlots = [];
  const spectators = [];

  const aisleAt = (ang) => {
    const step = (Math.PI * 2) / AISLES;
    let a = ((ang % step) + step) % step;
    if (a > step / 2) a -= step;
    return Math.abs(a) < AISLE_HALF;
  };

  for (let tier = 0; tier < TIER_N; tier++) {
    const rMid = INNER_R + (tier + 0.5) * TIER_D;
    const circ = Math.PI * 2 * rMid;
    const n = Math.max(24, Math.round(circ / SEAT_W));
    for (let i = 0; i < n; i++) {
      const ang = (i / n) * Math.PI * 2 + (tier % 2) * (Math.PI / n);
      const scaleH = caveaScale(ang);
      const x = Math.cos(ang) * rMid;
      const z = Math.sin(ang) * rMid;
      const yaw = yawTowardCenter(x, z);
      const ySeat = 0.18 + tier * TIER_H * scaleH;
      const ruined = rand() < (0.06 + tier * 0.018 + (1 - scaleH) * 0.22);
      if (aisleAt(ang)) {
        if (tier === 0 || rand() > 0.18) {
          stairSlots.push({
            x, y: ySeat * 0.5 + 0.08, z, yaw,
            sx: SEAT_W * 0.72, sy: Math.max(0.22, ySeat + 0.2), sz: TIER_D * 0.92,
          });
        }
        continue;
      }
      if (ruined) {
        if (rand() < 0.7) {
          rubbleSlots.push({
            x: x + (rand() - 0.5) * 1.1,
            y: 0.12 + rand() * 0.25,
            z: z + (rand() - 0.5) * 1.1,
            s: 0.45 + rand() * 0.9,
            rx: rand() * 0.6, ry: rand() * Math.PI, rz: rand() * 0.5,
          });
        }
        continue;
      }
      const h = 0.42 + scaleH * 0.18;
      seatSlots.push({
        x, y: ySeat + h * 0.5, z, yaw,
        sx: SEAT_W * 0.92, sy: h, sz: TIER_D * 0.78,
        shade: 0.78 + rand() * 0.28,
      });
      if (tier === 0 && i % 3 === 0 && scaleH > 0.45) {
        railSlots.push({
          x: Math.cos(ang) * (INNER_R + 0.35),
          y: 1.22,
          z: Math.sin(ang) * (INNER_R + 0.35),
          yaw, sx: SEAT_W * 0.95, sy: 0.07, sz: 0.07,
        });
      }
      if (spectators.length < MAX_SPECTATORS && rand() < (lowQuality ? 0.7 : 0.82)) {
        const lean = (rand() - 0.5) * 0.18;
        const hs = 0.88 + rand() * 0.28;
        spectators.push({
          x: x + (rand() - 0.5) * 0.18,
          y: ySeat + h + 0.02,
          z: z + (rand() - 0.5) * 0.18,
          yaw: yaw + (rand() - 0.5) * 0.2,
          lean,
          hs,
          phase: rand() * Math.PI * 2,
          shade: 0.55 + rand() * 0.35 - tier * 0.018,
          eyes: rand() < 0.045,
        });
      }
    }
  }

  // Extra rubble drifts along collapsed camera-side tiers and the plaza rim.
  const extraRubble = lowQuality ? 28 : 54;
  for (let i = 0; i < extraRubble; i++) {
    const ang = rand() * Math.PI * 2;
    const r = INNER_R - 1.5 + rand() * (TIER_N * TIER_D + 2);
    rubbleSlots.push({
      x: Math.cos(ang) * r,
      y: -0.28 + rand() * 0.3,
      z: Math.sin(ang) * r,
      s: 0.5 + rand() * 1.3,
      rx: rand() * 0.6, ry: rand() * Math.PI, rz: rand() * 0.5,
    });
  }

  function fillInstanced(geo, mat, slots, write) {
    if (!slots.length) return null;
    const mesh = new THREE.InstancedMesh(geo, mat, slots.length);
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    mesh.frustumCulled = true;
    slots.forEach((slot, i) => write(slot, i, mesh));
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    group.add(mesh);
    return mesh;
  }

  fillInstanced(boxGeo, seatMat, seatSlots, (s, i, mesh) => {
    dummy.position.set(s.x, s.y, s.z);
    dummy.rotation.set(0, s.yaw, 0);
    dummy.scale.set(s.sx, s.sy, s.sz);
    dummy.updateMatrix();
    mesh.setMatrixAt(i, dummy.matrix);
    mesh.setColorAt(i, color.setRGB(s.shade, s.shade * 0.97, s.shade * 0.92));
  });

  fillInstanced(boxGeo, stoneMat, stairSlots, (s, i, mesh) => {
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

  fillInstanced(boxGeo, rustMat, railSlots, (s, i, mesh) => {
    dummy.position.set(s.x, s.y, s.z);
    dummy.rotation.set(0, s.yaw, 0);
    dummy.scale.set(s.sx, s.sy, s.sz);
    dummy.updateMatrix();
    mesh.setMatrixAt(i, dummy.matrix);
  });

  const COLS = lowQuality ? 36 : 52;
  const columns = [];
  const lintels = [];
  const chunks = [];
  for (let i = 0; i < COLS; i++) {
    const ang = (i / COLS) * Math.PI * 2;
    const scaleH = caveaScale(ang);
    const broken = rand() < 0.18 + (1 - scaleH) * 0.35;
    const h = (broken ? 3.2 + rand() * 4.5 : 11.5 + rand() * 5.5) * (0.38 + 0.62 * scaleH);
    const x = Math.cos(ang) * FACADE_R;
    const z = Math.sin(ang) * FACADE_R;
    columns.push({ x, y: h * 0.5 - 0.4, z, h, yaw: ang, tilt: (rand() - 0.5) * 0.04 });
    if (!broken && rand() > 0.28) {
      const ang2 = ((i + 1) / COLS) * Math.PI * 2;
      const x2 = Math.cos(ang2) * FACADE_R;
      const z2 = Math.sin(ang2) * FACADE_R;
      const mx = (x + x2) / 2, mz = (z + z2) / 2;
      const span = Math.hypot(x2 - x, z2 - z);
      lintels.push({
        x: mx, y: h - 0.55, z: mz,
        yaw: Math.atan2(x2 - x, z2 - z) + Math.PI / 2,
        sx: span * 0.92, sy: 0.55 + rand() * 0.25, sz: 0.7,
      });
    }
    if (rand() < 0.4) {
      chunks.push({
        x: x + (rand() - 0.5) * 1.4,
        y: h + 0.4 + rand() * 1.6,
        z: z + (rand() - 0.5) * 1.4,
        yaw: ang + (rand() - 0.5) * 0.4,
        sx: 1.1 + rand() * 1.4,
        sy: 0.7 + rand() * 1.8 * scaleH,
        sz: 0.7 + rand() * 0.6,
        rx: (rand() - 0.5) * 0.2, rz: (rand() - 0.5) * 0.18,
      });
    }
  }

  fillInstanced(columnGeo, stoneMat, columns, (s, i, mesh) => {
    dummy.position.set(s.x, s.y, s.z);
    dummy.rotation.set(0, s.yaw, s.tilt);
    dummy.scale.set(1, s.h, 1);
    dummy.updateMatrix();
    mesh.setMatrixAt(i, dummy.matrix);
  });
  fillInstanced(boxGeo, concreteMat, lintels, (s, i, mesh) => {
    dummy.position.set(s.x, s.y, s.z);
    dummy.rotation.set(0, s.yaw, 0);
    dummy.scale.set(s.sx, s.sy, s.sz);
    dummy.updateMatrix();
    mesh.setMatrixAt(i, dummy.matrix);
  });
  fillInstanced(boxGeo, stoneDarkMat, chunks, (s, i, mesh) => {
    dummy.position.set(s.x, s.y, s.z);
    dummy.rotation.set(s.rx, s.yaw, s.rz);
    dummy.scale.set(s.sx, s.sy, s.sz);
    dummy.updateMatrix();
    mesh.setMatrixAt(i, dummy.matrix);
  });

  const brazierSlots = [];
  for (let i = 0; i < COLS; i += lowQuality ? 6 : 4) {
    if (rand() < 0.35) continue;
    const ang = (i / COLS) * Math.PI * 2;
    const scaleH = caveaScale(ang);
    if (scaleH < 0.4) continue;
    brazierSlots.push({
      x: Math.cos(ang) * (FACADE_R - 0.8),
      y: 2.4 + 6.5 * scaleH,
      z: Math.sin(ang) * (FACADE_R - 0.8),
    });
  }
  const braziers = fillInstanced(brazierGeo, brazierMat, brazierSlots, (s, i, mesh) => {
    dummy.position.set(s.x, s.y, s.z);
    dummy.rotation.set(0, 0, 0);
    dummy.scale.setScalar(1);
    dummy.updateMatrix();
    mesh.setMatrixAt(i, dummy.matrix);
  });

  const bodies = new THREE.InstancedMesh(torsoGeo, crowdMat, Math.max(1, spectators.length));
  const heads = new THREE.InstancedMesh(headGeo, crowdMat, Math.max(1, spectators.length));
  bodies.count = spectators.length;
  heads.count = spectators.length;
  bodies.castShadow = heads.castShadow = false;
  bodies.receiveShadow = heads.receiveShadow = false;
  bodies.frustumCulled = heads.frustumCulled = true;
  group.add(bodies, heads);

  const eyeSlots = spectators.filter((s) => s.eyes);
  const eyes = eyeSlots.length
    ? new THREE.InstancedMesh(eyeGeo, eyeMat, eyeSlots.length)
    : null;
  if (eyes) {
    eyes.castShadow = false;
    eyes.frustumCulled = true;
    group.add(eyes);
  }

  function writeCrowd(t, cheer) {
    for (let i = 0; i < spectators.length; i++) {
      const s = spectators[i];
      const bob = Math.sin(t * 1.35 + s.phase) * 0.028 + cheer * (0.07 + 0.04 * Math.sin(s.phase * 3));
      const sway = Math.sin(t * 0.9 + s.phase * 1.3) * 0.03;
      dummy.position.set(s.x, s.y + 0.36 * s.hs + bob, s.z);
      dummy.rotation.set(s.lean, s.yaw + sway, s.lean * 0.4);
      dummy.scale.set(s.hs, s.hs, s.hs);
      dummy.updateMatrix();
      bodies.setMatrixAt(i, dummy.matrix);
      dummy.position.set(s.x, s.y + 0.82 * s.hs + bob, s.z);
      dummy.rotation.set(s.lean * 0.5, s.yaw + sway, 0);
      dummy.scale.setScalar(s.hs);
      dummy.updateMatrix();
      heads.setMatrixAt(i, dummy.matrix);
    }
    bodies.instanceMatrix.needsUpdate = true;
    heads.instanceMatrix.needsUpdate = true;
    if (eyes) {
      for (let i = 0; i < eyeSlots.length; i++) {
        const s = eyeSlots[i];
        const bob = Math.sin(t * 1.35 + s.phase) * 0.028;
        dummy.position.set(
          s.x - Math.sin(s.yaw) * 0.16,
          s.y + 0.84 * s.hs + bob,
          s.z - Math.cos(s.yaw) * 0.16
        );
        dummy.rotation.set(0, 0, 0);
        dummy.scale.setScalar(1);
        dummy.updateMatrix();
        eyes.setMatrixAt(i, dummy.matrix);
      }
      eyes.instanceMatrix.needsUpdate = true;
    }
  }

  spectators.forEach((s, i) => {
    const shade = Math.max(0.18, Math.min(0.72, s.shade));
    color.setRGB(shade * 0.22, shade * 0.2, shade * 0.19);
    bodies.setColorAt(i, color);
    heads.setColorAt(i, color);
  });
  if (bodies.instanceColor) bodies.instanceColor.needsUpdate = true;
  if (heads.instanceColor) heads.instanceColor.needsUpdate = true;
  writeCrowd(0, 0);

  let cheer = 0;
  group.userData.cheer = () => { cheer = 1; };
  group.userData.update = (t, dt, animationsOn) => {
    if (cheer > 0) cheer = Math.max(0, cheer - dt * 1.15);
    if (!animationsOn) {
      if (cheer === 0 && group.userData._posed) return;
      writeCrowd(0, 0);
      group.userData._posed = true;
      return;
    }
    group.userData._posed = false;
    writeCrowd(t, cheer);
    brazierMat.emissiveIntensity = 1.15 + 0.28 * Math.sin(t * 7.3);
  };
  group.userData.stats = {
    seats: seatSlots.length,
    stairs: stairSlots.length,
    rubble: rubbleSlots.length,
    spectators: spectators.length,
    columns: columns.length,
    drawCalls:
      3 + // plaza + podium + foundation
      (seatSlots.length ? 1 : 0) +
      (stairSlots.length ? 1 : 0) +
      (rubbleSlots.length ? 1 : 0) +
      (railSlots.length ? 1 : 0) +
      (columns.length ? 1 : 0) +
      (lintels.length ? 1 : 0) +
      (chunks.length ? 1 : 0) +
      (brazierSlots.length ? 1 : 0) +
      2 + // crowd
      (eyes ? 1 : 0),
    innerR: INNER_R,
    outerR: OUTER_R,
  };
  return group;
}
