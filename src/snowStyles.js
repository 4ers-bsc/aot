// Crisp Frost snow ground. Bakes a tileable albedo, bump, normal, and
// roughness map once, then reuses those textures.
import * as THREE from "three";

const cache = new Map();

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

function paintPreset(size) {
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
  const grains = new Float32Array(size * size);

  const cfg = { period: 6, octaves: 6, seed: 63, bump: 2.15, repeat: 3.15, contrast: 1.12 };

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = (x / size) * cfg.period;
      const v = (y / size) * cfg.period;
      const drift = fbm(u, v, cfg.period, cfg.seed, 4);
      const wind = fbm(u * 1.7 + 2.4, v * 1.7 - 1.1, cfg.period * 2, cfg.seed + 5, 3);
      const ripple = Math.sin((u * 5 + v * 1.4) * (Math.PI * 2) / cfg.period + wind * 5.2);
      const dimple = fbm(u * 2.6, v * 2.6, cfg.period * 3, cfg.seed + 11, 3);
      const powder = fbm(u * 7.4, v * 7.4, cfg.period * 8, cfg.seed + 19, 3);
      const crystal = hash2(x, y, 91);
      const grain = powder * 0.72 + crystal * 0.28;
      const h = clamp01(
        drift * 0.5
        + wind * 0.14
        + (ripple * 0.5 + 0.5) * 0.12
        + (1 - dimple) * 0.08
        + grain * 0.16
      );
      const i = y * size + x;
      heights[i] = h;
      grains[i] = grain;
    }
  }

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = y * size + x;
      const h = heights[i];
      const grain = grains[i];
      const t = clamp01((h - 0.5) * cfg.contrast + 0.5);
      let r = lerp(242, 255, t);
      let g = lerp(245, 255, t);
      let b = lerp(248, 255, t);
      // Fine crystalline frost: cool highlights on grain peaks, powdery shade in the pits.
      const crystal = hash2(x, y, 44);
      if (crystal > 0.972) {
        r = lerp(r, 255, 0.7);
        g = lerp(g, 255, 0.75);
        b = 255;
      } else if (crystal < 0.045) {
        r = lerp(r, 232, 0.28);
        g = lerp(g, 236, 0.28);
        b = lerp(b, 242, 0.22);
      }
      r = lerp(r, r - 6, (0.5 - grain) * 0.35);
      g = lerp(g, g - 5, (0.5 - grain) * 0.35);
      const ai = i * 4;
      aImg.data[ai] = Math.round(clamp01(r / 255) * 255);
      aImg.data[ai + 1] = Math.round(clamp01(g / 255) * 255);
      aImg.data[ai + 2] = Math.round(clamp01(b / 255) * 255);
      aImg.data[ai + 3] = 255;

      const bv = Math.round(clamp01(h) * 255);
      bImg.data[ai] = bImg.data[ai + 1] = bImg.data[ai + 2] = bv;
      bImg.data[ai + 3] = 255;

      let roughV = 0.7;
      roughV += (0.52 - h) * 0.16;
      roughV += (grain - 0.5) * 0.1;
      if (crystal > 0.978) roughV -= 0.28;
      const rv = Math.round(clamp01(roughV) * 255);
      rImg.data[ai] = rImg.data[ai + 1] = rImg.data[ai + 2] = rv;
      rImg.data[ai + 3] = 255;
    }
  }

  const strength = cfg.bump * 5.4;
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

  // Sparse frost flecks only — keep the field clean white, never dirty static.
  const speckCount = 90;
  for (let s = 0; s < speckCount; s++) {
    const sx = Math.floor(hash2(s, 4, 3) * size);
    const sy = Math.floor(hash2(s, 4, 9) * size);
    const ai = (sy * size + sx) * 4;
    aImg.data[ai] = Math.min(255, aImg.data[ai] + 4);
    aImg.data[ai + 1] = Math.min(255, aImg.data[ai + 1] + 5);
    aImg.data[ai + 2] = 255;
  }

  actx.putImageData(aImg, 0, 0);
  bctx.putImageData(bImg, 0, 0);
  nctx.putImageData(nImg, 0, 0);
  rctx.putImageData(rImg, 0, 0);
  return { albedo, bump, normal, rough, cfg };
}

export function getSnowPack({ lowQuality = false, anisotropy = 1 } = {}) {
  const size = lowQuality ? 256 : 512;
  const key = `frost:${size}:${anisotropy}`;
  if (cache.has(key)) return cache.get(key);
  const painted = paintPreset(size);
  const pack = {
    repeat: painted.cfg.repeat,
    bumpScale: 0.16,
    normalScale: 0.98,
    albedo: textureFromCanvas(painted.albedo, painted.cfg.repeat, anisotropy),
    bump: textureFromCanvas(painted.bump, painted.cfg.repeat, anisotropy),
    normal: textureFromCanvas(painted.normal, painted.cfg.repeat, anisotropy),
    roughness: textureFromCanvas(painted.rough, painted.cfg.repeat, anisotropy),
  };
  cache.set(key, pack);
  return pack;
}

export function warmSnowPacks(opts) {
  getSnowPack(opts);
}
