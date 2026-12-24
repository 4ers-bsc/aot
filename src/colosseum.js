// Ruined circular Roman Colosseum ringing the Gulag yard.
// Cosmetic only: sits outside the playable square (MAP_HALF) and the corner
// watchtowers, never feeds collision, and uses its own visual PRNG so the
// shared arena RNG sequence is untouched.
//
// Cost profile:
//   * cavea is concentric stone-block seating lines, plus stairs, radial
//     masonry walls, brick rubble, piers, arches, attic chunks, jagged
//     fracture bricks, braziers and one snow-cap InstancedMesh;
//   * shared procedural brick/ashlar maps on every masonry surface;
//   * no spectators, no shadow casters, fog disabled so the outer rim still
//     reads when the player enables distance fog.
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

function caveaScale(ang) {
  const near = (Math.cos(ang) + Math.sin(ang)) / Math.SQRT2;
  return 1 - 0.78 * smooth(0.02, 0.82, near);
}

function summitWeight(ang) {
  const far = -(Math.cos(ang) + Math.sin(ang)) / Math.SQRT2;
  return smooth(0.28, 0.9, far);
}

function sectorRuin(ang) {
  const n = 0.46 * Math.sin(ang * 2.0 + 0.35)
    + 0.34 * Math.sin(ang * 3.7 - 1.15)
    + 0.28 * Math.sin(ang * 7.1 + 2.05);
  return smooth(-0.2, 0.9, n);
}

function yawTowardCenter(x, z) {
  return Math.atan2(x, z) + Math.PI;
}

function makeMasonryMaps(lowQuality) {
  if (typeof document === "undefined") {
    return { map: null, bumpMap: null, roughnessMap: null };
  }
  const W = lowQuality ? 256 : 512;
  const H = W;
  const albedo = document.createElement("canvas");
  const bump = document.createElement("canvas");
  const rough = document.createElement("canvas");
  albedo.width = bump.width = rough.width = W;
  albedo.height = bump.height = rough.height = H;
  const a = albedo.getContext("2d");
  const b = bump.getContext("2d");
  const r = rough.getContext("2d");
  a.fillStyle = "#1a1612";
  b.fillStyle = "#2a2a2a";
  r.fillStyle = "#d8d8d8";
  a.fillRect(0, 0, W, H);
  b.fillRect(0, 0, W, H);
  r.fillRect(0, 0, W, H);

  const rows = 10;
  const cols = 8;
  const bh = H / rows;
  const bw = W / cols;
  const rand = mulberry32(0xb71c4e11);
  for (let row = 0; row < rows; row++) {
    const off = (row % 2) * bw * 0.5;
    for (let col = -1; col <= cols; col++) {
      const x = col * bw + off + 2;
      const y = row * bh + 2;
      const w = bw - 4;
      const h = bh - 4;
      const tone = 78 + Math.floor(rand() * 38);
      const warm = 8 + Math.floor(rand() * 14);
      a.fillStyle = `rgb(${tone + warm},${tone + 2},${tone - 10})`;
      a.fillRect(x, y, w, h);
      const lift = 150 + Math.floor(rand() * 50);
      b.fillStyle = `rgb(${lift},${lift},${lift})`;
      b.fillRect(x, y, w, h);
      const rg = 170 + Math.floor(rand() * 50);
      r.fillStyle = `rgb(${rg},${rg},${rg})`;
      r.fillRect(x, y, w, h);
      if (rand() < 0.28) {
        a.strokeStyle = "rgba(20,16,12,0.55)";
        a.lineWidth = 1;
        a.beginPath();
        a.moveTo(x + rand() * w, y + rand() * h);
        a.lineTo(x + rand() * w, y + rand() * h);
        a.stroke();
      }
    }
  }
  for (let i = 0; i < 90; i++) {
    const x = rand() * W, y = rand() * H, s = 8 + rand() * 28;
    a.fillStyle = `rgba(12,10,8,${0.08 + rand() * 0.16})`;
    a.fillRect(x, y, s, s * 0.45);
  }

  const wrap = (c) => {
    const t = new THREE.CanvasTexture(c);
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.repeat.set(2.4, 2.4);
    t.anisotropy = 2;
    return t;
  };
  return { map: wrap(albedo), bumpMap: wrap(bump), roughnessMap: wrap(rough) };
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
  const BRICK_W = lowQuality ? 0.74 : 0.54;
  const FACADE_BASE = INNER_R + TIER_N * TIER_D + 2.6;
  const facadeR = (ang) => FACADE_BASE + summitWeight(ang) * SUMMIT_EXTRA * TIER_D;
  const OUTER_R = Math.max(COLOSSEUM_OUTER_R, FACADE_BASE + SUMMIT_EXTRA * TIER_D + 3.4);
  const PLAZA_INNER = mapHalf + 3.4;
  const SNOW_H = 0.07;

  const maps = makeMasonryMaps(lowQuality);
  const masonryMat = new THREE.MeshStandardMaterial({
    color: 0xffffff, roughness: 0.94, metalness: 0.04, fog: false,
    map: maps.map, bumpMap: maps.bumpMap, bumpScale: 0.18,
    roughnessMap: maps.roughnessMap,
    emissive: 0x16120e, emissiveIntensity: 0.05,
  });
  const masonryDarkMat = new THREE.MeshStandardMaterial({
    color: 0x8a8074, roughness: 0.96, metalness: 0.03, fog: false,
    map: maps.map, bumpMap: maps.bumpMap, bumpScale: 0.16,
    roughnessMap: maps.roughnessMap,
  });
  const snowMat = new THREE.MeshStandardMaterial({
    color: 0xffffff, roughness: 0.88, metalness: 0.02, fog: false,
    emissive: 0x8ea0b4, emissiveIntensity: 0.08,
  });
  const plazaSnowMat = new THREE.MeshStandardMaterial({
    color: 0xdde6ef, roughness: 0.9, metalness: 0.02, fog: false,
  });
  const brazierMat = new THREE.MeshStandardMaterial({
    color: 0xff7a32, emissive: 0xff5a18, emissiveIntensity: 1.35,
    roughness: 0.4, metalness: 0.1, fog: false,
  });

  const boxGeo = new THREE.BoxGeometry(1, 1, 1);
  const archGeo = new THREE.TorusGeometry(1, 0.2, 5, 11, Math.PI);
  const brazierGeo = new THREE.SphereGeometry(0.22, 6, 5);

  const dummy = new THREE.Object3D();
  const color = new THREE.Color();

  const plaza = new THREE.Mesh(
    new THREE.RingGeometry(PLAZA_INNER, INNER_R + 0.4, 72, 1),
    masonryDarkMat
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
    masonryMat
  );
  podium.position.y = 0.05;
  podium.castShadow = false;
  podium.receiveShadow = false;
  podium.matrixAutoUpdate = false;
  podium.updateMatrix();
  group.add(podium);

  const foundation = new THREE.Mesh(
    new THREE.RingGeometry(INNER_R - 0.2, INNER_R + TIER_MAX * TIER_D + 0.6, 72, 1),
    masonryDarkMat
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
  const radialSlots = [];
  const jaggedSlots = [];
  const snowSlots = [];

  const aisleAt = (ang) => {
    const step = (Math.PI * 2) / AISLES;
    let a = ((ang % step) + step) % step;
    if (a > step / 2) a -= step;
    return Math.abs(a) < AISLE_HALF;
  };

  const pushSnow = (x, y, z, yaw, sx, sy, sz) => {
    snowSlots.push({
      x, y, z, yaw, sx, sy, sz,
      shade: 0.88 + rand() * 0.12,
    });
  };

  const pushBrickPile = (x, y, z, n) => {
    for (let i = 0; i < n; i++) {
      rubbleSlots.push({
        x: x + (rand() - 0.5) * 1.3,
        y: y + rand() * 0.22,
        z: z + (rand() - 0.5) * 1.3,
        sx: 0.38 + rand() * 0.42,
        sy: 0.18 + rand() * 0.2,
        sz: 0.28 + rand() * 0.3,
        rx: rand() * 0.8, yaw: rand() * Math.PI, rz: rand() * 0.6,
        shade: 0.55 + rand() * 0.3,
      });
    }
    pushSnow(x, y + 0.28, z, rand() * Math.PI, 1.1 + rand() * 0.6, 0.08, 0.9);
  };

  const pushJagged = (x, y, z, yaw, n) => {
    for (let i = 0; i < n; i++) {
      jaggedSlots.push({
        x: x + (rand() - 0.5) * 0.9,
        y: y + rand() * 0.35,
        z: z + (rand() - 0.5) * 0.9,
        yaw: yaw + (rand() - 0.5) * 0.4,
        sx: 0.32 + rand() * 0.38,
        sy: 0.22 + rand() * 0.4,
        sz: 0.26 + rand() * 0.28,
        rx: (rand() - 0.5) * 0.35,
        rz: (rand() - 0.5) * 0.3,
        shade: 0.5 + rand() * 0.28,
      });
    }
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
          shade: 0.7 + rand() * 0.2,
        });
        if (tier % 2 === 0) {
          radialSlots.push({
            x: Math.cos(ang) * rMid,
            y: yLedge + 0.55,
            z: Math.sin(ang) * rMid,
            yaw,
            sx: 0.28, sy: 0.9 + scaleH * 0.35, sz: TIER_D * 0.92,
            shade: 0.62 + rand() * 0.2,
          });
        }
        if (rand() > 0.35) {
          pushSnow(x, yLedge + 0.12, z, yaw, Math.min(1.05, arc * 0.62), 0.05, TIER_D * 0.7);
        }
        continue;
      }

      if (collapsed) {
        pushBrickPile(x, 0.06, z, 3 + Math.floor(rand() * 3));
        pushJagged(x, yLedge + 0.2, z, yaw, 2 + Math.floor(rand() * 3));
        if (rand() < 0.45) {
          terraceSlots.push({
            x, y: yLedge + 0.12, z, yaw,
            sx: arc * (0.28 + rand() * 0.22),
            sy: 0.18 + rand() * 0.1,
            sz: TIER_D * 0.55,
            rx: (rand() - 0.5) * 0.22, rz: (rand() - 0.5) * 0.16,
            shade: 0.48 + rand() * 0.16,
          });
        }
        continue;
      }

      const uneven = (rand() - 0.5) * 0.08;
      const h = 0.36 + scaleH * 0.08;
      const nBricks = Math.max(2, Math.round(arc / BRICK_W));
      for (let b = 0; b < nBricks; b++) {
        if (rand() < 0.07 + ruin * 0.08) continue;
        const t = (b + 0.5) / nBricks;
        const a2 = ang + (t - 0.5) * (arc / rMid);
        const bx = Math.cos(a2) * rMid;
        const bz = Math.sin(a2) * rMid;
        terraceSlots.push({
          x: bx, y: yLedge + h * 0.5 + uneven, z: bz,
          yaw: yawTowardCenter(bx, bz),
          sx: (arc / nBricks) * 0.92,
          sy: h * (0.92 + rand() * 0.12),
          sz: TIER_D * 0.86,
          rx: (rand() - 0.5) * 0.03,
          rz: (rand() - 0.5) * 0.03,
          shade: 0.62 + rand() * 0.28,
        });
      }
      pushSnow(
        x, yLedge + h + uneven + SNOW_H * 0.5, z, yaw,
        arc * (0.78 + rand() * 0.16), SNOW_H + rand() * 0.03, TIER_D * (0.62 + rand() * 0.18)
      );

      if (tier === 0 && scaleH > 0.42 && ruin < 0.7 && rand() > 0.28) {
        const py = 0.92 + rand() * 0.12;
        parapetSlots.push({
          x: Math.cos(ang) * (INNER_R + 0.28),
          y: py,
          z: Math.sin(ang) * (INNER_R + 0.28),
          yaw,
          sx: arc * 0.7, sy: 0.38 + rand() * 0.16, sz: 0.28,
          shade: 0.68 + rand() * 0.2,
        });
        if (rand() < 0.35) pushJagged(x, py + 0.28, z, yaw, 2);
        pushSnow(
          Math.cos(ang) * (INNER_R + 0.28),
          py + 0.24,
          Math.sin(ang) * (INNER_R + 0.28),
          yaw, arc * 0.62, 0.07, 0.26
        );
      }
    }
  }

  const extraPiles = lowQuality ? 36 : 64;
  for (let i = 0; i < extraPiles; i++) {
    const ang = rand() * Math.PI * 2;
    const r = INNER_R - 1.6 + rand() * (TIER_MAX * TIER_D + 3.2);
    pushBrickPile(Math.cos(ang) * r, -0.28, Math.sin(ang) * r, 2 + Math.floor(rand() * 3));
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

  const writeBox = (s, i, mesh) => {
    const yaw = Number.isFinite(s.yaw) ? s.yaw : (Number.isFinite(s.ry) ? s.ry : 0);
    dummy.position.set(s.x, s.y, s.z);
    dummy.rotation.set(s.rx || 0, yaw, s.rz || 0);
    dummy.scale.set(s.sx, s.sy, s.sz);
    dummy.updateMatrix();
    mesh.setMatrixAt(i, dummy.matrix);
    const shade = s.shade != null ? s.shade : 1;
    mesh.setColorAt(i, color.setRGB(shade, shade * 0.94, shade * 0.84));
  };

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
          rx: 0, rz: (rand() - 0.5) * 0.12,
          shade: 0.6,
        });
        pushJagged(Math.cos(ang) * FACADE_R, 1.3, Math.sin(ang) * FACADE_R, ang, 3);
      }
      pushBrickPile(
        Math.cos(ang) * (FACADE_R - 1.2),
        0.12,
        Math.sin(ang) * (FACADE_R - 1.2),
        4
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
      rx: 0, rz: (rand() - 0.5) * (sheared ? 0.1 : 0.05),
      shade: 0.66 + rand() * 0.2,
    });
    pushSnow(x, pierH - 0.38, z, ang, 1.45, 0.09, 1.75);
    if (sheared || collapsed) pushJagged(x, pierH - 0.2, z, ang, 3);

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
      if (half) {
        pushJagged(Math.cos(mid) * midR, y + archR * 0.4, Math.sin(mid) * midR, mid, 3);
      } else {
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
        shade: 0.58 + rand() * 0.2,
      });
      pushSnow(x, ay + 0.55 * scaleH, z, ang, 1.4, 0.08, 0.9);
      if (rand() < 0.4) pushJagged(x, ay + 0.4, z, ang, 2);
    } else if (rand() < 0.75) {
      pushBrickPile(
        Math.cos(ang2) * (facadeR(ang2) - 1.1),
        0.16,
        Math.sin(ang2) * (facadeR(ang2) - 1.1),
        3
      );
    }
  }

  fillInstanced(boxGeo, masonryMat, terraceSlots, writeBox);
  fillInstanced(boxGeo, masonryMat, stairSlots, writeBox);
  fillInstanced(boxGeo, masonryDarkMat, rubbleSlots, writeBox);
  fillInstanced(boxGeo, masonryMat, parapetSlots, writeBox);
  fillInstanced(boxGeo, masonryMat, radialSlots, writeBox);
  fillInstanced(boxGeo, masonryDarkMat, jaggedSlots, writeBox);
  fillInstanced(boxGeo, masonryMat, piers, writeBox);
  fillInstanced(archGeo, masonryMat, arches, (s, i, mesh) => {
    dummy.position.set(s.x, s.y, s.z);
    dummy.rotation.set(0, s.yaw, 0);
    dummy.scale.set(s.s, s.s * s.squash, s.s);
    dummy.updateMatrix();
    mesh.setMatrixAt(i, dummy.matrix);
    mesh.setColorAt(i, color.setRGB(0.78, 0.72, 0.64));
  });
  fillInstanced(boxGeo, masonryDarkMat, attic, writeBox);
  fillInstanced(boxGeo, snowMat, snowSlots, (s, i, mesh) => {
    dummy.position.set(s.x, s.y, s.z);
    dummy.rotation.set(0, s.yaw, 0);
    dummy.scale.set(s.sx, s.sy, s.sz);
    dummy.updateMatrix();
    mesh.setMatrixAt(i, dummy.matrix);
    mesh.setColorAt(i, color.setRGB(s.shade, s.shade * 1.01, Math.min(1, s.shade * 1.04)));
  });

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
    jagged: jaggedSlots.length,
    radial: radialSlots.length,
    snow: snowSlots.length,
    spectators: 0,
    baseTiers: TIER_N,
    summitTiers: TIER_MAX,
    piers: piers.length,
    arches: arches.length,
    drawCalls:
      4 +
      (terraceSlots.length ? 1 : 0) +
      (stairSlots.length ? 1 : 0) +
      (rubbleSlots.length ? 1 : 0) +
      (parapetSlots.length ? 1 : 0) +
      (radialSlots.length ? 1 : 0) +
      (jaggedSlots.length ? 1 : 0) +
      (piers.length ? 1 : 0) +
      (arches.length ? 1 : 0) +
      (attic.length ? 1 : 0) +
      (snowSlots.length ? 1 : 0) +
      (brazierSlots.length ? 1 : 0),
    innerR: INNER_R,
    outerR: OUTER_R,
  };
  return group;
}
