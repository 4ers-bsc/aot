// Lightweight scenery OUTSIDE the arena: an open greyish snowfield that uses
// the same snow texture as the arena floor, with sparse clusters of small
// low-poly mountains, rocky outcrops and snow mounds scattered here and there.
//
// Cost profile (built once; live tone/brightness/extent changes only touch
// material colours, transforms and visibility, never geometry):
//   * at most THREE draw calls (one at Tight, none at Off):
//       1. outer snow ground: one flat plane, lit MeshStandardMaterial using
//          the ALREADY-LOADED arena snow albedo (getSnowPack) with a cool
//          greyish tint, world-space UVs matched to the arena floor so the
//          snow grain lines up seamlessly. No new textures.
//       2. sparse near terrain: nearby mountains, outcrops and mounds merged into one
//          non-indexed BufferGeometry with an unlit vertex-coloured
//          MeshBasicMaterial (flat per-face tones = faceted low-poly look);
//       3. distant silhouette peaks: same material type, split into their own
//          mesh so the extent setting can hide them or push them further out.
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

// Cool, muted grey-white multiplier: keeps the snow texture's grain and drifts
// but reads greyish/overcast next to the brighter arena floor.
// The snow albedo is nearly flat white (241-255); the inside snow's drifts and
// grain come from its normal map under the scene lights. The outer field only
// gets the dim night fill (no wall floods), so the tint is boosted above 1 to
// bring it to a cool greyish snow tone.
export const OUTER_SNOW_TINT = [1.2, 1.27, 1.36];
const SNOW_Y = -0.8;        // below the ledge underside (-0.5) and the arena floor (0)
const FIELD_HALF = 520;     // extends well past anything the camera can see

// -- Live "Outside Terrain" settings (tone / brightness / extent) -----------
export const OUTER_TERRAIN_KEY = "f10_outer_terrain_v1";
export const OUTER_TERRAIN_DEFAULTS = Object.freeze({ tone: "greyish", brightness: 1.0, extent: "normal" });
export const OUTER_TONES = ["greyish", "blackish"];
export const OUTER_EXTENTS = ["off", "tight", "normal", "wide"];
export const OUTER_BRIGHTNESS_MIN = 0.25;
export const OUTER_BRIGHTNESS_MAX = 1.6;

// Snow tint per tone (multiplied by brightness). greyish = the current cool
// slate-grey snow; blackish = dark charcoal snow that still shows the grain.
const SNOW_TONE = {
  greyish: OUTER_SNOW_TINT,
  blackish: [0.24, 0.25, 0.29],
};
// Terrain mesh uses baked vertex colours, so material.color multiplies them.
const TERRAIN_TONE = {
  greyish: [1, 1, 1],
  blackish: [0.34, 0.35, 0.39],
};
// Extent: snow skirt half-size (world units; ledge outer edge ~53) and which
// terrain tiers are shown. tight = narrow snow border, no terrain.
const EXTENT = {
  off:    { snowHalf: 0,   near: false, far: false },
  tight:  { snowHalf: 78,  near: false, far: false },
  normal: { snowHalf: FIELD_HALF, near: true, far: true },
  wide:   { snowHalf: 900, near: true, far: true, farScale: 1.35 },
};

export function normalizeOuterTerrainConfig(cfg = {}) {
  const d = OUTER_TERRAIN_DEFAULTS;
  const b = Number(cfg?.brightness);
  return {
    tone: OUTER_TONES.includes(cfg?.tone) ? cfg.tone : d.tone,
    brightness: Number.isFinite(b) ? Math.max(OUTER_BRIGHTNESS_MIN, Math.min(OUTER_BRIGHTNESS_MAX, b)) : d.brightness,
    extent: OUTER_EXTENTS.includes(cfg?.extent) ? cfg.extent : d.extent,
  };
}

export function loadOuterTerrainConfig() {
  try { return normalizeOuterTerrainConfig(JSON.parse(localStorage.getItem(OUTER_TERRAIN_KEY) || "null") || {}); }
  catch (_) { return { ...OUTER_TERRAIN_DEFAULTS }; }
}

function saveOuterTerrainConfig(cfg) {
  try { localStorage.setItem(OUTER_TERRAIN_KEY, JSON.stringify(cfg)); } catch (_) { /* private mode */ }
}

export function buildOuterTerrain({ mapHalf = 50, ledgeOut = 53.2 } = {}) {
  const rand = mulberry32(20261224);
  const mapWorld = mapHalf * 2;
  const group = new THREE.Group();
  group.name = "outerTerrain";
  group.matrixAutoUpdate = false;
  group.updateMatrix();

  // -- 1. Greyish snowy outer ground ------------------------------------------
  const snowGeo = new THREE.PlaneGeometry(FIELD_HALF * 2, FIELD_HALF * 2);
  snowGeo.rotateX(-Math.PI / 2);
  // Match the arena floor's UVs exactly: the floor is a MAP_WORLD plane rotated
  // -90deg about X, so uv = (x / MAP_WORLD + 0.5, 0.5 - z / MAP_WORLD). The
  // shared texture's own repeat then tiles both surfaces identically.
  const snowUv = snowGeo.attributes.uv;
  // Rewritten whenever the skirt is scaled so the snow grain keeps the same
  // world-space size as the arena floor (no stretching at Tight / Wide).
  function writeSnowUv(scale) {
    const p = snowGeo.attributes.position;
    for (let i = 0; i < p.count; i++) snowUv.setXY(i, (p.getX(i) * scale) / mapWorld + 0.5, 0.5 - (p.getZ(i) * scale) / mapWorld);
    snowUv.needsUpdate = true;
  }
  writeSnowUv(1);
  // Lit, so the shared snow normal map produces the same drifts as inside.
  const snowMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 1, metalness: 0, fog: false });
  snowMat.color.setRGB(...OUTER_SNOW_TINT);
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
    applyTone();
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
  // walls so an open band of greyish snow surrounds the arena.
  // Each entry: [kind, x, z, radius, height(, extra)]
  const placed = [];
  const counts = { mountains: 0, outcrops: 0, mounds: 0 };
  function add(kind, x, z, radius, height, sides) {
    // Never let terrain creep onto the ledge / arena.
    const cheb = Math.max(Math.abs(x), Math.abs(z));
    if (cheb - radius < ledgeOut + 6) return;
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
  // Everything before this point is the "near" tier (own mesh, one draw call);
  // the silhouettes go into a second mesh so Wide can push them further out
  // without moving the near clusters.
  const nearFloats = pos.length;
  add("peak", -150, -120, 22, 26, 5);
  add("peak", 60, -160, 22, 26, 5);
  add("peak", 160, 40, 20, 22, 5);
  add("peak", -60, 160, 22, 24, 5);

  function makeTerrainMesh(from, to, name) {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute(pos.slice(from, to), 3));
    geo.setAttribute("color", new THREE.Float32BufferAttribute(col.slice(from, to), 3));
    geo.computeBoundingSphere();
    const m = new THREE.MeshBasicMaterial({ vertexColors: true, fog: false });
    const mesh = new THREE.Mesh(geo, m);
    mesh.name = name;
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    group.add(mesh);
    return mesh;
  }
  const terrain = makeTerrainMesh(0, nearFloats, "outerMountains");
  const farTerrain = makeTerrainMesh(nearFloats, pos.length, "outerDistantMountains");
  const mat = terrain.material;

  // -- Live settings ---------------------------------------------------------
  let config = loadOuterTerrainConfig();

  function applyTone() {
    const b = config.brightness;
    const st = SNOW_TONE[config.tone], tt = TERRAIN_TONE[config.tone];
    snowMat.color.setRGB(st[0] * b, st[1] * b, st[2] * b);
    mat.color.setRGB(tt[0] * b, tt[1] * b, tt[2] * b);
    farTerrain.material.color.copy(mat.color);
  }

  function applyExtent() {
    const e = EXTENT[config.extent];
    const on = config.extent !== "off";
    snow.visible = on;
    terrain.visible = on && e.near;
    farTerrain.visible = on && e.far;
    if (on) {
      const sc = e.snowHalf / FIELD_HALF;
      if (snow.scale.x !== sc) {
        snow.scale.set(sc, 1, sc);
        snow.updateMatrix();
        writeSnowUv(sc);
      }
    }
    const fs = e.farScale || 1;
    if (farTerrain.scale.x !== fs) {
      // Silhouettes sit far out (cheb >= ~150, radius ~22); scaling about the
      // origin pushes them outward and keeps their feet on the snow plane.
      farTerrain.scale.set(fs, 1, fs);
      farTerrain.updateMatrix();
    }
  }

  // Apply a partial config live (no geometry rebuilds). Persists by default.
  function setConfig(partial = {}, { persist = true } = {}) {
    config = normalizeOuterTerrainConfig({ ...config, ...partial });
    applyTone();
    applyExtent();
    if (persist) saveOuterTerrainConfig(config);
    return { ...config };
  }
  applyTone();
  applyExtent();

  const terrainTris = pos.length / 9;
  group.userData.applySnowPack = applySnowPack;
  group.userData.setConfig = setConfig;
  group.userData.getConfig = () => ({ ...config });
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
