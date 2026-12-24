// Lightweight scenery OUTSIDE the arena: a muted grey snowfield with low-poly
// snow-dusted mountain ridges ringing the fortress.
//
// Cost profile (built once, never touched again):
//   * exactly ONE draw call: snowfield + every mountain merged into a single
//     non-indexed BufferGeometry, drawn with one unlit MeshBasicMaterial that
//     uses vertex colours (flat per-face tones give the faceted low-poly look
//     without lighting, normals or textures);
//   * no textures, no lights, no shadow casting/receiving, no transparency;
//   * static transform (matrixAutoUpdate off) and no per-frame updates;
//   * frustumCulled, but the ring surrounds the camera so it is normally drawn.
// Everything sits below the arena floor / outside the ledge, so the playable
// arena, its walls and gameplay are untouched.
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
const lerp = (a, b, t) => a + (b - a) * t;

// Cheap value noise on a lattice (for rolling snow drifts).
function noise2(x, z, seed) {
  const h = (ix, iz) => {
    let n = Math.imul(ix, 374761393) ^ Math.imul(iz, 668265263) ^ Math.imul(seed, 1442695041);
    n = Math.imul(n ^ (n >>> 13), 1274126177);
    return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
  };
  const x0 = Math.floor(x), z0 = Math.floor(z);
  const fx = smooth(0, 1, x - x0), fz = smooth(0, 1, z - z0);
  return lerp(lerp(h(x0, z0), h(x0 + 1, z0), fx), lerp(h(x0, z0 + 1), h(x0 + 1, z0 + 1), fx), fz);
}

export function buildOuterTerrain({ mapHalf = 50, ledgeOut = 53.2 } = {}) {
  const rand = mulberry32(20261224);
  const pos = [];
  const col = [];
  const c = new THREE.Color();

  // Palette: cool, desaturated overcast greys ("greyed" snow), darker rock.
  const SNOW_NEAR = new THREE.Color(0x767d86);
  const SNOW_MID = new THREE.Color(0x666d75);
  const SNOW_FAR = new THREE.Color(0x3a3f46);
  const HAZE = new THREE.Color(0x0b0d11); // blends into the night backdrop
  const ROCK = new THREE.Color(0x565d66);
  const ROCK_DARK = new THREE.Color(0x3a4048);
  const PEAK_SNOW = new THREE.Color(0xb4bbc3);

  const FIELD_Y = -1.4;       // snowfield level: below the ledge underside (-0.5)
  const FIELD_HALF = 520;     // extends well past anything the camera can see
  const SEG = 56;             // grid resolution of the snowfield
  const LEDGE_BOTTOM = -0.5;

  // Snow surface height: flat and tucked under the ledge near the arena, then
  // rolling drifts further out, with a skirt that climbs to just under the
  // ledge so the black platform side is hidden behind snow.
  function snowY(x, z) {
    const cheb = Math.max(Math.abs(x), Math.abs(z));
    const drift = (noise2(x / 26, z / 26, 7) - 0.5) * 2.2 + (noise2(x / 9, z / 9, 3) - 0.5) * 0.6;
    const rise = smooth(ledgeOut + 6, ledgeOut + 40, cheb);
    let y = FIELD_Y + drift * rise;
    // Skirt: from the ledge outer edge outward, snow rises to meet the ledge.
    if (cheb < ledgeOut + 6) {
      const t = smooth(ledgeOut - 0.2, ledgeOut + 6, cheb); // 0 at ledge, 1 outward
      y = lerp(LEDGE_BOTTOM - 0.08, y, t);
    }
    return y;
  }

  function snowColor(x, z, y, out) {
    const cheb = Math.max(Math.abs(x), Math.abs(z));
    const n = noise2(x / 18, z / 18, 11);
    out.copy(SNOW_NEAR).lerp(SNOW_MID, smooth(ledgeOut, 120, cheb));
    out.lerp(SNOW_FAR, smooth(120, 260, cheb));
    out.lerp(HAZE, smooth(260, 470, cheb));
    // subtle tonal variation + drift shading (higher = slightly lighter)
    const shade = 0.94 + n * 0.1 + Math.max(-0.04, Math.min(0.05, (y - FIELD_Y) * 0.03));
    out.multiplyScalar(shade);
    return out;
  }

  const tmp = new THREE.Color();
  function pushVert(x, y, z, color) {
    pos.push(x, y, z);
    col.push(color.r, color.g, color.b);
  }

  // -- Snowfield grid ---------------------------------------------------------
  const step = (FIELD_HALF * 2) / SEG;
  const gx = (i) => -FIELD_HALF + i * step;
  const V = [];
  for (let j = 0; j <= SEG; j++) {
    V[j] = [];
    for (let i = 0; i <= SEG; i++) {
      const x = gx(i), z = gx(j);
      V[j][i] = [x, snowY(x, z), z];
    }
  }
  const vc = (p) => snowColor(p[0], p[2], p[1], new THREE.Color());
  for (let j = 0; j < SEG; j++) {
    for (let i = 0; i < SEG; i++) {
      const a = V[j][i], b = V[j][i + 1], d = V[j + 1][i], e = V[j + 1][i + 1];
      // Skip quads fully inside the arena footprint (hidden under the floor).
      const inside = [a, b, d, e].every((p) => Math.max(Math.abs(p[0]), Math.abs(p[2])) < mapHalf - step);
      if (inside) continue;
      pushVert(...a, vc(a)); pushVert(...d, vc(d)); pushVert(...b, vc(b));
      pushVert(...b, vc(b)); pushVert(...d, vc(d)); pushVert(...e, vc(e));
    }
  }
  const snowTris = pos.length / 9;

  // -- Mountains --------------------------------------------------------------
  // Faceted peaks: an irregular base ring, a mid ring and an offset summit.
  // Faces are coloured per-triangle: dark rock at the foot, grey rock on the
  // flanks, snow on the upper faces (more snow on faces turned to the light).
  const lightDir = new THREE.Vector3(0.5, 0.7, 0.3).normalize();
  const A = new THREE.Vector3(), B = new THREE.Vector3(), C = new THREE.Vector3();
  const nrm = new THREE.Vector3();
  function face(p, q, r, kind, baseY, topY) {
    A.set(...p); B.set(...q); C.set(...r);
    nrm.subVectors(B, A).cross(C.clone().sub(A)).normalize();
    if (nrm.y < 0) nrm.negate();
    const lit = Math.max(0, nrm.dot(lightDir));
    const avgY = (p[1] + q[1] + r[1]) / 3;
    const hgt = (avgY - baseY) / Math.max(1e-3, topY - baseY);
    if (kind === "snow" || hgt > 0.5) {
      c.copy(PEAK_SNOW).multiplyScalar(0.8 + 0.22 * lit);
      if (hgt < 0.62) c.lerp(ROCK, 0.45);
    } else if (hgt > 0.22) {
      c.copy(ROCK).multiplyScalar(0.8 + 0.3 * lit);
      if (hgt > 0.36) c.lerp(PEAK_SNOW, (hgt - 0.36) * 1.6);
    } else {
      c.copy(ROCK_DARK).lerp(ROCK, 0.4 + lit * 0.6);
    }
    // Distance haze: far peaks sink toward the backdrop colour.
    const cx = (p[0] + q[0] + r[0]) / 3, cz = (p[2] + q[2] + r[2]) / 3;
    const cheb = Math.max(Math.abs(cx), Math.abs(cz));
    tmp.copy(HAZE);
    c.lerp(tmp, smooth(200, 420, cheb) * 0.85);
    // Slight per-face jitter so neighbouring faces read as facets.
    c.multiplyScalar(0.96 + rand() * 0.08);
    pushVert(...p, c); pushVert(...q, c); pushVert(...r, c);
  }

  function peak(cx, cz, radius, height, sides) {
    const baseY = snowY(cx, cz) - 1.0;
    const topY = baseY + height;
    const rot = rand() * Math.PI * 2;
    const base = [], mid = [];
    for (let k = 0; k < sides; k++) {
      const a = rot + (k / sides) * Math.PI * 2;
      const rb = radius * (0.8 + rand() * 0.4);
      base.push([cx + Math.cos(a) * rb, snowY(cx + Math.cos(a) * rb, cz + Math.sin(a) * rb) - 1.2, cz + Math.sin(a) * rb]);
      const am = a + (rand() - 0.5) * 0.3;
      const rm = radius * (0.38 + rand() * 0.18);
      const ym = baseY + height * (0.42 + rand() * 0.14);
      mid.push([cx + Math.cos(am) * rm, ym, cz + Math.sin(am) * rm]);
    }
    const apex = [cx + (rand() - 0.5) * radius * 0.2, topY, cz + (rand() - 0.5) * radius * 0.2];
    for (let k = 0; k < sides; k++) {
      const k2 = (k + 1) % sides;
      face(base[k], mid[k], base[k2], "rock", baseY, topY);
      face(base[k2], mid[k], mid[k2], "rock", baseY, topY);
      face(mid[k], apex, mid[k2], "snow", baseY, topY);
    }
  }

  // Ridges ring the arena. Peaks on the far side (away from the fixed
  // isometric camera at +x/+z) are tall and form the backdrop; peaks on the
  // near, camera-facing sides stay low so they never cover the arena.
  let peaks = 0;
  const camFar = (x, z) => -(x + z) / Math.SQRT2; // >0 on the far side
  function ringPeaks(count, rMin, rMax, hMin, hMax, radMin, radMax, sides) {
    for (let k = 0; k < count; k++) {
      const a = ((k + rand() * 0.7) / count) * Math.PI * 2;
      // Square-ish ring so peaks line up with the square arena edges.
      const dx = Math.cos(a), dz = Math.sin(a);
      const m = Math.max(Math.abs(dx), Math.abs(dz));
      const r = lerp(rMin, rMax, rand()) / m;
      const x = dx * r, z = dz * r;
      const far = camFar(dx / m, dz / m) / Math.SQRT2; // -1 near .. 1 far
      const h = lerp(hMin, hMax, (far + 1) / 2) * (0.8 + rand() * 0.4);
      peak(x, z, lerp(radMin, radMax, rand()), h, sides);
      peaks++;
    }
  }
  ringPeaks(30, 63, 76, 8, 26, 11, 17, 6);     // foothills in the margin visible at full zoom-out
  ringPeaks(30, 84, 112, 10, 34, 15, 25, 6);   // main ridge
  ringPeaks(22, 140, 200, 12, 40, 26, 44, 6);  // taller far range behind it
  ringPeaks(16, 230, 310, 12, 36, 36, 60, 5);  // distant hazy silhouettes

  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute("color", new THREE.Float32BufferAttribute(col, 3));
  geo.computeBoundingSphere();

  const mat = new THREE.MeshBasicMaterial({ vertexColors: true, fog: false });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = "outerTerrain";
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  mesh.matrixAutoUpdate = false;
  mesh.frustumCulled = true;
  mesh.updateMatrix();
  mesh.userData.stats = { triangles: pos.length / 9, snowTriangles: snowTris, peaks, vertices: pos.length / 3 };
  return mesh;
}
