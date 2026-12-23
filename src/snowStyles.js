// Temporary snow-style presets for PR preview. Each preset bakes a tileable
// albedo, bump, normal, and roughness map once, then reuses those textures.
import * as THREE from "three";

export const SNOW_STORAGE_KEY = "gulag_snow_style";

export const SNOW_PRESETS = [
  { id: 1, key: "soft-powder", label: "Soft Powder" },
  { id: 2, key: "windswept", label: "Wind-Swept Drifts" },
  { id: 3, key: "packed-yard", label: "Packed Yard" },
  { id: 4, key: "crisp-frost", label: "Crisp Frost" },
];

const cache = new Map();

export function readSnowStyle() {
  try {
    const n = Number(localStorage.getItem(SNOW_STORAGE_KEY));
    if (n >= 1 && n <= 4) return n;
  } catch (_) { /* private mode */ }
  return 1;
}

export function writeSnowStyle(id) {
  try { localStorage.setItem(SNOW_STORAGE_KEY, String(id)); } catch (_) { /* ignore */ }
}

function hash2(ix, iy, seed) {
  let n = Math.imul(ix | 0, 374761393) ^ Math.imul(iy | 0, 668265263) ^ Math.imul(seed | 0, 1442695041);
  n = Math.imul(n ^ (n >>> 13), 1274126177);
  return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
}

function fade(t) {
  return t * t * (3 - 2 * t);
}

function valueNoise(x, y, period, seed) {
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const fx = fade(x - x0);
  const fy = fade(y - y0);
  const wrap = (v) => ((v % period) + period) % period;
  const xa = wrap(x0);
  const ya = wrap(y0);
  const xb = wrap(x0 + 1);
  const yb = wrap(y0 + 1);
  const v00 = hash2(xa, ya, seed);
  const v10 = hash2(xb, ya, seed);
  const v01 = hash2(xa, yb, seed);
  const v11 = hash2(xb, yb, seed);
  const a = v00 + (v10 - v00) * fx;
  const b = v01 + (v11 - v01) * fx;
  return a + (b - a) * fy;
}

function fbm(x, y, period, seed, octaves) {
  let amp = 0.5;
  let freq = 1;
  let sum = 0;
  let norm = 0;
  for (let i = 0; i < octaves; i++) {
    sum += amp * valueNoise(x * freq, y * freq, period * freq, seed + i * 17);
    norm += amp;
    amp *= 0.5;
    freq *= 2;
  }
  return sum / norm;
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function makeCanvas(size) {
  const c = document.createElement("canvas");
  c.width = c.height = size;
  return c;
}

function textureFromCanvas(canvas, repeat, anisotropy) {
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(repeat, repeat);
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = anisotropy;
  tex.needsUpdate = true;
  return tex;
}

function paintPreset(id, size) {
  const albedo = makeCanvas(size);
  const bump = makeCanvas(size);
  const normal = makeCanvas(size);
  const rough = makeCanvas(size);
  const actx = albedo.getContext("2d");
  const bctx = bump.getContext("2d");
  const nctx = normal.getContext("2d");
  const rctx = rough.getContext("2d");
  const aImg = actx.createImageData(size, size);
  const bImg = bctx.createImageData(size, size);
  const nImg = nctx.createImageData(size, size);
  const rImg = rctx.createImageData(size, size);
  const heights = new Float32Array(size * size);

  const cfg = {
    1: { period: 5, octaves: 5, seed: 11, bump: 1.15, repeat: 2.4, contrast: 0.72 },
    2: { period: 7, octaves: 5, seed: 29, bump: 2.6, repeat: 2.1, contrast: 0.9 },
    3: { period: 4, octaves: 4, seed: 47, bump: 0.85, repeat: 2.6, contrast: 0.55 },
    4: { period: 6, octaves: 6, seed: 63, bump: 1.35, repeat: 2.8, contrast: 1.05 },
  }[id];

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = (x / size) * cfg.period;
      const v = (y / size) * cfg.period;
      let h;
      if (id === 2) {
        const wind = fbm(u * 0.42 + v * 0.95, v * 0.28, cfg.period, cfg.seed, cfg.octaves);
        const ridge = 1 - Math.abs(wind * 2 - 1);
        const broad = fbm(u * 0.7, v * 0.7, cfg.period, cfg.seed + 3, 3);
        h = clamp01(ridge * 0.72 + broad * 0.28);
      } else if (id === 4) {
        const broad = fbm(u, v, cfg.period, cfg.seed, 4);
        const grain = fbm(u * 3.2, v * 3.2, cfg.period * 3, cfg.seed + 8, 3);
        h = clamp01(broad * 0.78 + grain * 0.22);
      } else if (id === 3) {
        h = fbm(u, v, cfg.period, cfg.seed, cfg.octaves);
        const scuff = fbm(u * 1.6 + 2.2, v * 1.6, cfg.period, cfg.seed + 5, 3);
        if (scuff > 0.62) h -= (scuff - 0.62) * 0.55;
        h = clamp01(h);
      } else {
        h = fbm(u, v, cfg.period, cfg.seed, cfg.octaves);
      }
      heights[y * size + x] = h;
    }
  }

  const shade = (h) => {
    const t = clamp01((h - 0.5) * cfg.contrast + 0.5);
    if (id === 1) {
      return [
        lerp(156, 236, t),
        lerp(170, 234, t),
        lerp(188, 226, t),
      ];
    }
    if (id === 2) {
      return [
        lerp(148, 228, t),
        lerp(160, 226, t),
        lerp(176, 220, t),
      ];
    }
    if (id === 3) {
      return [
        lerp(150, 206, t),
        lerp(146, 198, t),
        lerp(140, 190, t),
      ];
    }
    return [
      lerp(168, 246, t),
      lerp(184, 248, t),
      lerp(214, 255, t),
    ];
  };

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = y * size + x;
      const h = heights[i];
      const [r, g, b] = shade(h);
      const ai = i * 4;
      aImg.data[ai] = r;
      aImg.data[ai + 1] = g;
      aImg.data[ai + 2] = b;
      aImg.data[ai + 3] = 255;

      const bv = Math.round(clamp01(h) * 255);
      bImg.data[ai] = bImg.data[ai + 1] = bImg.data[ai + 2] = bv;
      bImg.data[ai + 3] = 255;

      let roughV = id === 4 ? 0.78 : id === 2 ? 0.86 : id === 3 ? 0.94 : 0.9;
      roughV += (0.5 - h) * 0.08;
      if (id === 2) {
        const spark = hash2(x, y, 91);
        if (spark > 0.965) roughV -= 0.28;
      }
      if (id === 4) {
        const glint = hash2(x, y, 17);
        if (glint > 0.978) roughV -= 0.34;
      }
      const rv = Math.round(clamp01(roughV) * 255);
      rImg.data[ai] = rImg.data[ai + 1] = rImg.data[ai + 2] = rv;
      rImg.data[ai + 3] = 255;
    }
  }

  const strength = cfg.bump * (id === 2 ? 7.5 : 4.2);
  const sample = (x, y) => heights[((y + size) % size) * size + ((x + size) % size)];
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = (sample(x + 1, y) - sample(x - 1, y)) * strength;
      const dy = (sample(x, y + 1) - sample(x, y - 1)) * strength;
      let nx = -dx;
      let ny = -dy;
      let nz = 1;
      const len = Math.hypot(nx, ny, nz) || 1;
      nx /= len; ny /= len; nz /= len;
      const ai = (y * size + x) * 4;
      nImg.data[ai] = Math.round((nx * 0.5 + 0.5) * 255);
      nImg.data[ai + 1] = Math.round((ny * 0.5 + 0.5) * 255);
      nImg.data[ai + 2] = Math.round((nz * 0.5 + 0.5) * 255);
      nImg.data[ai + 3] = 255;
    }
  }

  // Sparse natural specks: frozen tufts, twigs, and pebbles. Not static noise.
  const speckCount = id === 3 ? 420 : id === 4 ? 180 : 260;
  for (let s = 0; s < speckCount; s++) {
    const sx = Math.floor(hash2(s, id, 3) * size);
    const sy = Math.floor(hash2(s, id, 9) * size);
    const kind = hash2(s, id, 21);
    const dark = kind < 0.55 ? [42, 48, 40] : kind < 0.82 ? [58, 52, 46] : [74, 78, 84];
    const reach = kind < 0.7 ? 1 : 2;
    for (let oy = -reach; oy <= reach; oy++) {
      for (let ox = -reach; ox <= reach; ox++) {
        if (ox * ox + oy * oy > reach * reach) continue;
        if (hash2(sx + ox, sy + oy, s) < 0.35) continue;
        const px = (sx + ox + size) % size;
        const py = (sy + oy + size) % size;
        const ai = (py * size + px) * 4;
        const fadeSpeck = 0.55 + hash2(px, py, s) * 0.3;
        aImg.data[ai] = Math.round(lerp(aImg.data[ai], dark[0], fadeSpeck));
        aImg.data[ai + 1] = Math.round(lerp(aImg.data[ai + 1], dark[1], fadeSpeck));
        aImg.data[ai + 2] = Math.round(lerp(aImg.data[ai + 2], dark[2], fadeSpeck));
      }
    }
  }

  if (id === 3) {
    for (let s = 0; s < 18; s++) {
      const cx = hash2(s, 3, 4) * size;
      const cy = hash2(s, 3, 8) * size;
      const rad = 10 + hash2(s, 3, 12) * 22;
      for (let y = Math.floor(cy - rad); y <= cy + rad; y++) {
        for (let x = Math.floor(cx - rad); x <= cx + rad; x++) {
          const dx = x - cx;
          const dy = (y - cy) * 1.35;
          const d = Math.hypot(dx, dy) / rad;
          if (d > 1) continue;
          const px = (x + size) % size;
          const py = (y + size) % size;
          const ai = (py * size + px) * 4;
          const w = (1 - d) * 0.22;
          aImg.data[ai] = Math.round(lerp(aImg.data[ai], 118, w));
          aImg.data[ai + 1] = Math.round(lerp(aImg.data[ai + 1], 108, w));
          aImg.data[ai + 2] = Math.round(lerp(aImg.data[ai + 2], 98, w));
        }
      }
    }
  }

  actx.putImageData(aImg, 0, 0);
  bctx.putImageData(bImg, 0, 0);
  nctx.putImageData(nImg, 0, 0);
  rctx.putImageData(rImg, 0, 0);
  return { albedo, bump, normal, rough, cfg };
}

export function getSnowPack(id, { lowQuality = false, anisotropy = 1 } = {}) {
  const preset = id >= 1 && id <= 4 ? id : 1;
  const size = lowQuality ? 256 : 512;
  const key = `${preset}:${size}:${anisotropy}`;
  if (cache.has(key)) return cache.get(key);
  const painted = paintPreset(preset, size);
  const pack = {
    id: preset,
    repeat: painted.cfg.repeat,
    bumpScale: preset === 2 ? 0.085 : preset === 3 ? 0.028 : 0.045,
    normalScale: preset === 2 ? 0.85 : preset === 4 ? 0.42 : 0.38,
    albedo: textureFromCanvas(painted.albedo, painted.cfg.repeat, anisotropy),
    bump: textureFromCanvas(painted.bump, painted.cfg.repeat, anisotropy),
    normal: textureFromCanvas(painted.normal, painted.cfg.repeat, anisotropy),
    roughness: textureFromCanvas(painted.rough, painted.cfg.repeat, anisotropy),
  };
  cache.set(key, pack);
  return pack;
}

export function warmSnowPacks(opts) {
  for (let id = 1; id <= 4; id++) getSnowPack(id, opts);
}
