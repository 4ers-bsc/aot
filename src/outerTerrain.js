// Lightweight scenery OUTSIDE the arena: an open blackish snowfield that uses
// the same snow texture as the arena floor, with sparse clusters of small
// low-poly mountains, rocky outcrops and snow mounds scattered here and there.
//
// Cost profile (built once, never touched again):
//   * exactly TWO draw calls:
//       1. outer snow ground: one flat plane, lit MeshStandardMaterial using
//          the ALREADY-LOADED arena snow albedo (getSnowPack) with a cool
//          dark charcoal tint, world-space UVs matched to the arena floor so the
//          snow grain lines up seamlessly. No new textures.
//       2. sparse terrain: every mountain, outcrop and mound merged into one
//          non-indexed BufferGeometry with an unlit vertex-coloured
//          MeshBasicMaterial (flat per-face tones = faceted low-poly look);
//   * no shadow casting/receiving, no transparency;
//   * static transforms (matrixAutoUpdate off) and no per-frame updates.
// The snow plane sits below the ledge underside, so nothing z-fights with the
// arena floor or ledge, and the playable arena and gameplay are untouched.
import * as THREE from "three";

// Deterministic PRNG so the terrain looks identical on every load.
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

// Locked look (user request): the outside is always blackish. Colours are given
// as sRGB hex so Three.js converts them to linear correctly; the earlier
// [0.24, 0.25, 0.29] passed to setRGB() was a LINEAR value, which displays as
// ~52% sRGB grey, and applySnowPack() then overwrote the snow tint with the old
// bright greyish OUTER_SNOW_TINT -- which is why the outside looked grey.
// Dark charcoal-black snow that still faintly shows the shared snow grain.
export const OUTER_BLACKISH_SNOW = "#1c2026";
// Multiplies the terrain vertex colours: dark obsidian/charcoal rock with
// muted dark-grey snow caps, matching the blackish outer snow.
const OUTER_BLACKISH_TERRAIN = "#22262e";
const SNOW_Y = -0.8;        // below the ledge underside (-0.5) and the arena floor (0)
const FIELD_HALF = 520;     // extends well past anything the camera can see

export function buildOuterTerrain({ mapHalf = 50, ledgeOut = 53.2, keepOut = 0 } = {}) {
  const rand = mulberry32(20261224);
  const mapWorld = mapHalf * 2;
  const group = new THREE.Group();
  group.name = "outerTerrain";
  group.matrixAutoUpdate = false;
  group.updateMatrix();

  // -- 1. Blackish snowy outer ground ------------------------------------------
  const snowGeo = new THREE.PlaneGeometry(FIELD_HALF * 2, FIELD_HALF * 2);
  snowGeo.rotateX(-Math.PI / 2);
  // Match the arena floor's UVs exactly: the floor is a MAP_WORLD plane rotated
  // -90deg about X, so uv = (x / MAP_WORLD + 0.5, 0.5 - z / MAP_WORLD). The
  // shared texture's own repeat then tiles both surfaces identically.
  {
    const p = snowGeo.attributes.position, uv = snowGeo.attributes.uv;
    for (let i = 0; i < p.count; i++) uv.setXY(i, p.getX(i) / mapWorld + 0.5, 0.5 - p.getZ(i) / mapWorld);
    uv.needsUpdate = true;
  }
  // Lit, so the shared snow normal map produces the same drifts as inside.
  const snowMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 1, metalness: 0, fog: false });
  snowMat.color.set(OUTER_BLACKISH_SNOW); // locked blackish tone (sRGB hex)
  const snow = new THREE.Mesh(snowGeo, snowMat);
  snow.name = "outerSnow";
  snow.position.y = SNOW_Y;
  snow.castShadow = false;
  snow.receiveShadow = false;
  snow.matrixAutoUpdate = false;
  snow.updateMatrix();
  group.add(snow);

  // Keep the outer snow in sync with the arena floor's snow pack. Reuses the
  // pack's texture objects (no clones), so no new textures are allocated.
  function applySnowPack(pack) {
    if (!pack) return;
    snowMat.map = pack.albedo || null;
    snowMat.normalMap = pack.normal || null;
    const ns = pack.normalScale ?? 1;
    snowMat.normalScale = new THREE.Vector2(ns, ns);
    snowMat.color.set(OUTER_BLACKISH_SNOW); // keep the locked blackish tone (sRGB hex)
    snowMat.needsUpdate = true;
  }

  // -- 2. Sparse mountains / outcrops / mounds --------------------------------
  const pos = [];
  const col = [];
  const c = new THREE.Color();
  const tmp = new THREE.Color();
  const ROCK = new THREE.Color(0x5b636d);
  const ROCK_DARK = new THREE.Color(0x3f464f);
  const PEAK_SNOW = new THREE.Color(0xc3cad2);   // greyish snow caps
  const MOUND = new THREE.Color(0xa9b1ba);       // snow mounds: greyish snow
  const MOUND_SHADE = new THREE.Color(0x848d97);
  const HAZE = new THREE.Color(0x3a3f46);

  const lightDir = new THREE.Vector3(0.5, 0.7, 0.3).normalize();
  const A = new THREE.Vector3(), B = new THREE.Vector3(), C = new THREE.Vector3();
  const nrm = new THREE.Vector3();

  function pushFace(p, q, r, color) {
    pos.push(...p, ...q, ...r);
    for (let k = 0; k < 3; k++) col.push(color.r, color.g, color.b);
  }
  function faceNormal(p, q, r) {
    A.set(...p); B.set(...q); C.set(...r);
    nrm.subVectors(B, A).cross(C.clone().sub(A)).normalize();
    if (nrm.y < 0) nrm.negate();
    return Math.max(0, nrm.dot(lightDir));
  }
  function haze(color, x, z) {
    const cheb = Math.max(Math.abs(x), Math.abs(z));
    color.lerp(tmp.copy(HAZE), smooth(220, 460, cheb) * 0.7);
  }

  // Rock face colouring for mountains and outcrops: dark foot, grey flanks,
  // greyish snow on upper / upward-facing faces.
  function rockFace(p, q, r, baseY, topY, snowLine) {
    const lit = faceNormal(p, q, r);
    const hgt = ((p[1] + q[1] + r[1]) / 3 - baseY) / Math.max(1e-3, topY - baseY);
    if (hgt > snowLine) {
      c.copy(PEAK_SNOW).multiplyScalar(0.8 + 0.22 * lit);
      if (hgt < snowLine + 0.14) c.lerp(ROCK, 0.4);
    } else if (hgt > 0.2) {
      c.copy(ROCK).multiplyScalar(0.8 + 0.3 * lit);
      if (hgt > snowLine - 0.18) c.lerp(PEAK_SNOW, (hgt - (snowLine - 0.18)) * 1.8);
    } else {
      c.copy(ROCK_DARK).lerp(ROCK, 0.4 + lit * 0.6);
    }
    haze(c, (p[0] + q[0] + r[0]) / 3, (p[2] + q[2] + r[2]) / 3);
    c.multiplyScalar(0.96 + rand() * 0.08);
    pushFace(p, q, r, c);
  }

  const BASE = SNOW_Y - 0.6; // feet sink slightly into the snow plane

  // Faceted peak: irregular base ring, mid ring, offset summit.
  function peak(cx, cz, radius, height, sides, snowLine = 0.5) {
    const topY = SNOW_Y + height;
    const rot = rand() * Math.PI * 2;
    const base = [], mid = [];
    for (let k = 0; k < sides; k++) {
      const a = rot + (k / sides) * Math.PI * 2;
      const rb = radius * (0.78 + rand() * 0.44);
      base.push([cx + Math.cos(a) * rb, BASE, cz + Math.sin(a) * rb]);
      const am = a + (rand() - 0.5) * 0.3;
      const rm = radius * (0.38 + rand() * 0.18);
      mid.push([cx + Math.cos(am) * rm, SNOW_Y + height * (0.42 + rand() * 0.14), cz + Math.sin(am) * rm]);
    }
    const apex = [cx + (rand() - 0.5) * radius * 0.25, topY, cz + (rand() - 0.5) * radius * 0.25];
    for (let k = 0; k < sides; k++) {
      const k2 = (k + 1) % sides;
      rockFace(base[k], mid[k], base[k2], BASE, topY, snowLine);
      rockFace(base[k2], mid[k], mid[k2], BASE, topY, snowLine);
      rockFace(mid[k], apex, mid[k2], BASE, topY, snowLine);
    }
  }

  // Low rocky outcrop: squat irregular boulder cluster, little or no snow.
  function outcrop(cx, cz, radius, height) {
    peak(cx, cz, radius, height, 5, 0.85);
  }

  // Subtle snow mound: low faceted dome, greyish snow with shaded flanks.
  function mound(cx, cz, radius, height) {
    const sides = 6;
    const rot = rand() * Math.PI * 2;
    const base = [];
    for (let k = 0; k < sides; k++) {
      const a = rot + (k / sides) * Math.PI * 2 + (rand() - 0.5) * 0.25;
      const rb = radius * (0.8 + rand() * 0.4);
      base.push([cx + Math.cos(a) * rb, BASE, cz + Math.sin(a) * rb]);
    }
    const top = [cx + (rand() - 0.5) * radius * 0.3, SNOW_Y + height, cz + (rand() - 0.5) * radius * 0.3];
    for (let k = 0; k < sides; k++) {
      const p = base[k], q = base[(k + 1) % sides];
      const lit = faceNormal(p, top, q);
      c.copy(MOUND_SHADE).lerp(MOUND, 0.35 + 0.65 * lit);
      haze(c, cx, cz);
      c.multiplyScalar(0.97 + rand() * 0.05);
      pushFace(p, top, q, c);
    }
  }

  // Hand-placed, natural scatter (deterministic). Coordinates are world units;
  // the ledge outer edge is at ledgeOut (~53). Everything keeps clear of the
  // walls and the ruined Colosseum rim so peaks never punch through the cavea.
  // Each entry: [kind, x, z, radius, height(, extra)]
  const placed = [];
  const counts = { mountains: 0, outcrops: 0, mounds: 0 };
  const clearR = Math.max(ledgeOut + 6, keepOut);
  function add(kind, x, z, radius, height, sides) {
    // Never let terrain creep onto the ledge / arena / Colosseum.
    const cheb = Math.max(Math.abs(x), Math.abs(z));
    if (cheb - radius < ledgeOut + 6) return;
    if (Math.hypot(x, z) - radius < clearR) return;
    if (kind === "peak") { peak(x, z, radius, height, sides || 6); counts.mountains++; }
    else if (kind === "rock") { outcrop(x, z, radius, height); counts.outcrops++; }
    else { mound(x, z, radius, height); counts.mounds++; }
    placed.push([x, z, radius]);
  }

  // Sparse, natural scatter. Most features sit in the band of outer snow that
  // is actually visible around the walls at full zoom-out (about 10-45 units
  // past the ledge), with wide stretches of open greyish snow between clusters.
  // Far side (-x / -z, top of the isometric view): two small clusters.
  add("peak", -92, -80, 10, 14, 6);
  add("peak", -77, -92, 7, 9, 5);
  add("rock", -104, -68, 4.5, 3);
  add("mound", -70, -74, 7, 1.6);

  add("peak", 62, -90, 10, 13, 6);
  add("rock", 78, -80, 5, 3.5);
  add("mound", 48, -80, 7, 1.5);

  // Left / right flanks.
  add("peak", -90, 30, 10, 13, 6);
  add("peak", -99, 46, 6.5, 8, 5);
  add("mound", -80, 12, 7, 1.6);

  add("peak", 88, -22, 9, 12, 6);
  add("rock", 78, -38, 4.5, 3);
  add("mound", 96, -6, 7, 1.5);

  // Near side (+x / +z, bottom of the view): lower and fewer.
  add("peak", -30, 92, 9, 11, 5);
  add("rock", -14, 84, 4.5, 3);
  add("mound", -46, 82, 7, 1.5);

  add("peak", 84, 84, 10, 12, 6);
  add("mound", 70, 96, 7, 1.6);
  add("rock", 98, 70, 4.5, 3);

  // Isolated single features to break up the open snow.
  add("mound", 16, -86, 8, 1.8);
  add("rock", -86, -32, 5, 3.5);
  add("mound", 90, 36, 7, 1.6);
  add("rock", 30, 92, 4.5, 3);

  // A few distant silhouettes further out, seen when the camera pans.
  add("peak", -150, -120, 22, 26, 5);
  add("peak", 60, -160, 22, 26, 5);
  add("peak", 160, 40, 20, 22, 5);
  add("peak", -60, 160, 22, 24, 5);

  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute("color", new THREE.Float32BufferAttribute(col, 3));
  geo.computeBoundingSphere();
  const mat = new THREE.MeshBasicMaterial({ vertexColors: true, fog: false });
  mat.color.set(OUTER_BLACKISH_TERRAIN); // locked blackish tone (sRGB hex)
  const terrain = new THREE.Mesh(geo, mat);
  terrain.name = "outerMountains";
  terrain.castShadow = false;
  terrain.receiveShadow = false;
  terrain.matrixAutoUpdate = false;
  terrain.updateMatrix();
  group.add(terrain);

  const terrainTris = pos.length / 9;
  group.userData.applySnowPack = applySnowPack;
  group.userData.stats = {
    snowTriangles: 2,
    terrainTriangles: terrainTris,
    triangles: 2 + terrainTris,
    vertices: 4 + pos.length / 3,
    ...counts,
    features: placed.length,
  };
  return group;
}
