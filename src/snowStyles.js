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

  const cfg = { period: 6, octaves: 6, seed: 63, bump: 1.35, repeat: 2.8, contrast: 1.05 };

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = (x / size) * cfg.period;
      const v = (y / size) * cfg.period;
      const broad = fbm(u, v, cfg.period, cfg.seed, 4);
      const grain = fbm(u * 3.2, v * 3.2, cfg.period * 3, cfg.seed + 8, 3);
      const h = clamp01(broad * 0.78 + grain * 0.22);
      heights[y * size + x] = h;
    }
  }

  const shade = (h) => {
    const t = clamp01((h - 0.5) * cfg.contrast + 0.5);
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

      let roughV = 0.78;
      roughV += (0.5 - h) * 0.08;
      const glint = hash2(x, y, 17);
      if (glint > 0.978) roughV -= 0.34;
      const rv = Math.round(clamp01(roughV) * 255);
      rImg.data[ai] = rImg.data[ai + 1] = rImg.data[ai + 2] = rv;
      rImg.data[ai + 3] = 255;
    }
  }

  const strength = cfg.bump * 4.2;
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
  const speckCount = 180;
  for (let s = 0; s < speckCount; s++) {
    const sx = Math.floor(hash2(s, 4, 3) * size);
    const sy = Math.floor(hash2(s, 4, 9) * size);
    const kind = hash2(s, 4, 21);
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
    bumpScale: 0.045,
    normalScale: 0.42,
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
  getFileSnowPack(3, opts);
}

const fileCache = new Map();

const FILE_PACKS = {
  2: { name: "sculpted", repeat: 5.5, bumpScale: 0.02, normalScale: 0.85 },
  3: { name: "plain", repeat: 3.1, bumpScale: 0.01, normalScale: 0.26 },
  4: { name: "drift", repeat: 1.7, bumpScale: 0.02, normalScale: 1.35 },
  5: { name: "glaze", repeat: 3.2, bumpScale: 0.016, normalScale: 0.92 },
};

function fileTexture(url, repeat, anisotropy, color) {
  const tex = new THREE.TextureLoader().load(url);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(repeat, repeat);
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = anisotropy;
  if (color) tex.encoding = THREE.sRGBEncoding;
  return tex;
}

export function getFileSnowPack(choice, { anisotropy = 1 } = {}) {
  const cfg = FILE_PACKS[choice] || FILE_PACKS[3];
  const key = `${cfg.name}:${anisotropy}`;
  if (fileCache.has(key)) return fileCache.get(key);
  const pack = {
    repeat: cfg.repeat,
    bumpScale: cfg.bumpScale,
    normalScale: cfg.normalScale,
    albedo: fileTexture(`/textures/snow/${cfg.name}-albedo.webp`, cfg.repeat, anisotropy, true),
    normal: fileTexture(`/textures/snow/${cfg.name}-normal.webp`, cfg.repeat, anisotropy, false),
    roughness: fileTexture(`/textures/snow/${cfg.name}-rough.webp`, cfg.repeat, anisotropy, false),
    bump: null,
  };
  fileCache.set(key, pack);
  return pack;
}

export function getSculptedSnowPack(opts = {}) {
  return getFileSnowPack(2, opts);
}

export function getSnowStylePack(choice, opts = {}) {
  if (choice === 1) return getSnowPack(opts);
  return getFileSnowPack(choice, opts);
}
