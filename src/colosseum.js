// Ruined circular Roman Colosseum ringing the Gulag yard.
// Cosmetic only: sits outside the playable square (MAP_HALF) and the corner
// watchtowers, never feeds collision, and uses its own visual PRNG so the
// shared arena RNG sequence is untouched.
//
// Cost profile:
//   * cavea is weathered stone terrace ledges (not modern seats), plus
//     stairs, rubble, piers, curved arch rings, attic chunks and braziers;
//   * the crowd is exactly two InstancedMeshes (torso + head);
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
  return 1 - 0.78 * smooth(0.02, 0.82, near);
}

function yawTowardCenter(x, z) {
  return Math.atan2(x, z) + Math.PI;
}

export const COLOSSEUM_INNER_R = 78.6;
export const COLOSSEUM_OUTER_R = 110.2;

export function buildColosseum({ mapHalf = 50, lowQuality = false } = {}) {
  const rand = mulberry32(0xc01a55e0);
  const group = new THREE.Group();
  group.name = "colosseum";

  const INNER_R = COLOSSEUM_INNER_R;
  const TIER_N = lowQuality ? 8 : 11;
  const TIER_D = 2.22;
  const TIER_H = 1.12;
  const AISLES = 12;
  const AISLE_HALF = 0.038;
  const SEG_W = lowQuality ? 2.7 : 2.15;
  const FACADE_R = INNER_R + TIER_N * TIER_D + 2.6;
  const OUTER_R = Math.max(COLOSSEUM_OUTER_R, FACADE_R + 3.4);
  const PLAZA_INNER = mapHalf + 3.4;
  const MAX_SPECTATORS = lowQuality ? 1080 : 2760;
  const CROWD_STEP = lowQuality ? 0.78 : 0.56;

  const limestoneMat = new THREE.MeshStandardMaterial({
    color: 0xffffff, roughness: 0.95, metalness: 0.03, fog: false,
    emissive: 0x1c1610, emissiveIntensity: 0.07,
  });
  const stoneMat = new THREE.MeshStandardMaterial({
    color: 0x5c5348, roughness: 0.96, metalness: 0.03, fog: false,
    emissive: 0x16120e, emissiveIntensity: 0.06,
  });
  const stoneDarkMat = new THREE.MeshStandardMaterial({
    color: 0x2c2824, roughness: 0.97, metalness: 0.02, fog: false,
  });
  const travertineMat = new THREE.MeshStandardMaterial({
    color: 0x6e6354, roughness: 0.93, metalness: 0.04, fog: false,
    emissive: 0x1a140e, emissiveIntensity: 0.05,
  });
  const crowdMat = new THREE.MeshStandardMaterial({
    color: 0xffffff, roughness: 0.92, metalness: 0.02, fog: false,
    emissive: 0x1a1410, emissiveIntensity: 0.12,
  });
  const eyeMat = new THREE.MeshBasicMaterial({
    color: 0xc45a28, fog: false, transparent: true, opacity: 0.5,
  });
  const brazierMat = new THREE.MeshStandardMaterial({
    color: 0xff7a32, emissive: 0xff5a18, emissiveIntensity: 1.35,
    roughness: 0.4, metalness: 0.1, fog: false,
  });

  const boxGeo = new THREE.BoxGeometry(1, 1, 1);
  const rubbleGeo = new THREE.DodecahedronGeometry(0.55, 0);
  // Semicircular voussoir ring: true curved arch profile, reused by every bay.
  const archGeo = new THREE.TorusGeometry(1, 0.2, 5, 11, Math.PI);
  const torsoGeo = new THREE.CylinderGeometry(0.2, 0.28, 0.7, 5);
  const headGeo = new THREE.SphereGeometry(0.18, 5, 4);
  const eyeGeo = new THREE.SphereGeometry(0.032, 4, 3);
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

  const terraceSlots = [];
  const stairSlots = [];
  const rubbleSlots = [];
  const parapetSlots = [];
  const spectators = [];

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
  };

  for (let tier = 0; tier < TIER_N; tier++) {
    const rMid = INNER_R + (tier + 0.5) * TIER_D;
    const circ = Math.PI * 2 * rMid;
    const n = Math.max(28, Math.round(circ / SEG_W));
    for (let i = 0; i < n; i++) {
      const ang = (i / n) * Math.PI * 2 + (tier % 2) * (Math.PI / n);
      const scaleH = caveaScale(ang);
      const x = Math.cos(ang) * rMid;
      const z = Math.sin(ang) * rMid;
      const yaw = yawTowardCenter(x, z);
      const yLedge = 0.12 + tier * TIER_H * scaleH;
      const collapsed = rand() < (0.05 + tier * 0.016 + (1 - scaleH) * 0.28);
      const arc = (Math.PI * 2 * rMid) / n;

      if (aisleAt(ang)) {
        stairSlots.push({
          x, y: yLedge * 0.5 + 0.06, z, yaw,
          sx: Math.min(1.15, arc * 0.7),
          sy: Math.max(0.2, yLedge + 0.18),
          sz: TIER_D * 0.94,
        });
        continue;
      }

      if (collapsed) {
        pushRubble(x + (rand() - 0.5) * 1.2, 0.08 + rand() * 0.28, z + (rand() - 0.5) * 1.2, 0.5 + rand() * 1.05);
        if (rand() < 0.55) {
          terraceSlots.push({
            x, y: yLedge + 0.1, z, yaw,
            sx: arc * (0.42 + rand() * 0.28),
            sy: 0.16 + rand() * 0.12,
            sz: TIER_D * (0.45 + rand() * 0.25),
            rx: (rand() - 0.5) * 0.18, rz: (rand() - 0.5) * 0.12,
            shade: 0.42 + rand() * 0.16,
          });
        }
        continue;
      }

      const uneven = (rand() - 0.5) * 0.08;
      const h = 0.34 + scaleH * 0.1 + rand() * 0.06;
      terraceSlots.push({
        x, y: yLedge + h * 0.5 + uneven, z, yaw,
        sx: arc * 0.98,
        sy: h,
        sz: TIER_D * 0.9,
        rx: (rand() - 0.5) * 0.05,
        rz: (rand() - 0.5) * 0.04,
        shade: 0.58 + rand() * 0.28,
      });

      if (tier === 0 && scaleH > 0.42 && rand() > 0.22) {
        parapetSlots.push({
          x: Math.cos(ang) * (INNER_R + 0.28),
          y: 0.92 + rand() * 0.12,
          z: Math.sin(ang) * (INNER_R + 0.28),
          yaw,
          sx: arc * 0.7, sy: 0.38 + rand() * 0.16, sz: 0.28,
        });
      }

      // Pack this stone ledge shoulder-to-shoulder with shadowed spectators.
      const standY = yLedge + h + uneven;
      const nPeople = Math.max(1, Math.round(arc / CROWD_STEP));
      for (let p = 0; p < nPeople && spectators.length < MAX_SPECTATORS; p++) {
        const t = nPeople === 1 ? 0.5 : (p + 0.5) / nPeople;
        const a2 = ang + (t - 0.5) * (arc / rMid);
        const jitterR = (rand() - 0.5) * 0.16;
        const px = Math.cos(a2) * (rMid + jitterR);
        const pz = Math.sin(a2) * (rMid + jitterR);
        const lean = (rand() - 0.5) * 0.22;
        const hs = 0.86 + rand() * 0.3;
        spectators.push({
          x: px,
          y: standY,
          z: pz,
          yaw: yawTowardCenter(px, pz) + (rand() - 0.5) * 0.28,
          lean,
          hs,
          phase: rand() * Math.PI * 2,
          shade: 0.5 + rand() * 0.38 - tier * 0.016,
          eyes: rand() < 0.028,
        });
      }
    }
  }

  const extraRubble = lowQuality ? 46 : 88;
  for (let i = 0; i < extraRubble; i++) {
    const ang = rand() * Math.PI * 2;
    const r = INNER_R - 1.6 + rand() * (TIER_N * TIER_D + 3.2);
    const spill = caveaScale(ang) < 0.55 || rand() < 0.45;
    pushRubble(
      Math.cos(ang) * r,
      -0.3 + rand() * (spill ? 0.55 : 0.28),
      Math.sin(ang) * r,
      0.45 + rand() * 1.45
    );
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

  const BAYS = lowQuality ? 32 : 44;
  const piers = [];
  const arches = [];
  const attic = [];
  for (let i = 0; i < BAYS; i++) {
    const ang = (i / BAYS) * Math.PI * 2;
    const scaleH = caveaScale(ang);
    const collapsed = rand() < 0.14 + (1 - scaleH) * 0.42;
    const levels = collapsed ? 1 : scaleH > 0.72 ? 3 : scaleH > 0.42 ? 2 : 1;
    const pierH = (collapsed ? 2.6 + rand() * 2.4 : 4.1 * levels + 1.6 + rand() * 1.4) * (0.34 + 0.66 * scaleH);
    const x = Math.cos(ang) * FACADE_R;
    const z = Math.sin(ang) * FACADE_R;
    piers.push({
      x, y: pierH * 0.5 - 0.42, z,
      yaw: ang,
      sx: 1.35 + rand() * 0.25,
      sy: pierH,
      sz: 1.7 + rand() * 0.2,
      tilt: (rand() - 0.5) * 0.05,
    });

    const ang2 = ((i + 1) / BAYS) * Math.PI * 2;
    const mid = ang + Math.PI / BAYS;
    const bayW = (Math.PI * 2 * FACADE_R) / BAYS;
    const archR = Math.min(1.55, bayW * 0.38);
    for (let lv = 0; lv < levels; lv++) {
      if (collapsed && rand() < 0.55) continue;
      if (rand() < 0.12 + (1 - scaleH) * 0.2) continue;
      const y = 1.55 + lv * 4.05 * (0.45 + 0.55 * scaleH);
      if (y + archR > pierH - 0.2) continue;
      arches.push({
        x: Math.cos(mid) * FACADE_R,
        y,
        z: Math.sin(mid) * FACADE_R,
        yaw: mid + Math.PI / 2,
        s: archR * (0.92 + rand() * 0.1),
        squash: 0.92 + rand() * 0.12,
      });
    }

    if (!collapsed && rand() > 0.22) {
      attic.push({
        x: x + (rand() - 0.5) * 0.4,
        y: pierH + 0.35 + rand() * 1.5 * scaleH,
        z: z + (rand() - 0.5) * 0.4,
        yaw: ang + (rand() - 0.5) * 0.25,
        sx: 1.3 + rand() * 1.6,
        sy: 0.7 + rand() * 2.1 * scaleH,
        sz: 0.85 + rand() * 0.5,
        rx: (rand() - 0.5) * 0.22,
        rz: (rand() - 0.5) * 0.2,
      });
    } else if (rand() < 0.7) {
      pushRubble(
        Math.cos(ang2) * (FACADE_R - 1.1),
        0.2 + rand() * 0.5,
        Math.sin(ang2) * (FACADE_R - 1.1),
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
    mesh.setColorAt(i, color.setRGB(s.shade * 0.92, s.shade * 0.84, s.shade * 0.7));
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

  const brazierSlots = [];
  for (let i = 0; i < BAYS; i += lowQuality ? 5 : 3) {
    if (rand() < 0.32) continue;
    const ang = (i / BAYS) * Math.PI * 2;
    const scaleH = caveaScale(ang);
    if (scaleH < 0.4) continue;
    brazierSlots.push({
      x: Math.cos(ang) * (FACADE_R - 0.9),
      y: 2.2 + 7.2 * scaleH,
      z: Math.sin(ang) * (FACADE_R - 0.9),
    });
  }
  fillInstanced(brazierGeo, brazierMat, brazierSlots, (s, i, mesh) => {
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
      dummy.position.set(s.x, s.y + 0.35 * s.hs + bob, s.z);
      dummy.rotation.set(s.lean, s.yaw + sway, s.lean * 0.45);
      dummy.scale.set(s.hs, s.hs, s.hs);
      dummy.updateMatrix();
      bodies.setMatrixAt(i, dummy.matrix);
      dummy.position.set(s.x, s.y + 0.8 * s.hs + bob, s.z);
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
          s.x - Math.sin(s.yaw) * 0.15,
          s.y + 0.82 * s.hs + bob,
          s.z - Math.cos(s.yaw) * 0.15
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
    const shade = Math.max(0.16, Math.min(0.7, s.shade));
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
    terraces: terraceSlots.length,
    stairs: stairSlots.length,
    rubble: rubbleSlots.length,
    spectators: spectators.length,
    piers: piers.length,
    arches: arches.length,
    drawCalls:
      3 +
      (terraceSlots.length ? 1 : 0) +
      (stairSlots.length ? 1 : 0) +
      (rubbleSlots.length ? 1 : 0) +
      (parapetSlots.length ? 1 : 0) +
      (piers.length ? 1 : 0) +
      (arches.length ? 1 : 0) +
      (attic.length ? 1 : 0) +
      (brazierSlots.length ? 1 : 0) +
      2 +
      (eyes ? 1 : 0),
    innerR: INNER_R,
    outerR: OUTER_R,
  };
  return group;
}
