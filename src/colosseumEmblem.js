// Compact crowned-ape stencil for the Colosseum cavea.
// The mask is a 2-bit downsample of the royal crown + pale ape face
// (black field and the tiny corner signature omitted). Runtime paints a
// small weathered canvas; nothing ships the source PNG.
import * as THREE from "three";

export const EMBLEM_W = 96;
export const EMBLEM_H = 104;
// 2 bits/cell, row-major, 4 cells/byte: 0 empty, 1 gilded crown, 2 chalk face.
const EMBLEM_MASK_B64 =
  "AAAAAAAAAAAAAVVVVAAAAAAAAAAAAAAAAAAAAAAAAAAAQRVVVQAAAAAAAAAAAAAAAAAAAAAAAAAAABFVVQAAAAAAAAAAAAAAAAAAAAAAAAAAAARFVQAAAAAAAAAAAAAAAAAAAAAAAAAAAAFFVQAAAAAAAAAAAAAAAAAAAAAAAAAVVVVVVVQAAAAAAAAAAAAAAAAAAAAAAAAARVVVVVUAAAAAAAAAAAAAAAAAAAAAAAAAVVVVVVVAAAAAAAAAAAAAAAAAAAAAAAAEEVVVVVUAAAAAAAAAAAAAAAAAAAAAAABVVVVVVVUAAAAAAAAAAAAAAAAAAAAAAAARVVVVVVQAAAAAAAAAAAAAAAAAAAAAAAABFFVVVUAAAAAAAAAAAAAAAAAAAAAAAAAAABVVVVAAAAAAAAAAAAAAAAAAAAAAAAAAAABVVUAAAAAAAAAAAAAAAAAAAAAAAAVVVVVVVVVVVUAAAAAAAAAAAAAAAAAAAVVVVVVVVVVVVVUAAAAAAAAAAAAAAAAAVVVVVVVVVVVVVVVUAAAAAAAAAAAAAAAVVVVVVVVVVVVVVVVVQAAAAAAAAAAAAABVVVVVVVVVVVVVVVVVUAAAAAAAAAAAAABVVVVVVVVVVVVVVVVVVQAAAAAAAAAAAABVVVVVVVVVVVVVVVVVVUAAAAAAAAAAAAVVVVVVVVVVRVVVVVVVVUAAAAAAAAAAAAVVVVVVVVVVQVVVVVVVVVAAAAAAAAAAABVVVVVVVVVVQVVVVVVVVVAAAAAAAAAAABRVVVVVVVVVAFVVVVVVVVAAAAAAAAAAAAVVVVVVVVVVVVVVVVVVVVAAAAAAAAAAAAVVVVVVVVVVVVVVVVVVVVAAAAAAAAAAAAFVVVVVVVVVVVVVVVVVVUAAAAAAAAAAAAAVVVVVVVVVVVVVVVVVVQAAAAAAAAAAAAAVVVVVVVVVVVVVVVVVVAAAAAAAAAAAAAAVVVVVVVVVVVVVVVVVVAAAAAAAAAAAAAAEVVVVVVVVVVVVVVVVVAAAAAAAAAAAAAAFVVVVVVVVVVVVVVVVVAAAAAAAAAAAAABVVVVVVVVVVVVVVVVVVAAAAAAAAAAAAAAVVVVVVVVVVVVVVVVVVAAAAAAAAAAAAAAVVVVVVVVVVVVVVVVVVAAAAAAAAAAAAAAVVVVVVVVVVVVVVVVVVAAAAAAAAAAAAAAVVVVVVVVVVVVVVVVVVQAAAAAAAAAAAAAVVVVVVVVVVVVVVVVVVQAAAAAAAAAAAAAFVVVVVVVVVVVVVVVVVQAAAAAAAAAAAAAVVVVVVVVVVVVVVVVVVAAAAAAAAAAAAAAVVVVVVVVVVVVVVVVVVAAAAAAAAAAAAAAVVVVVVVVVVVVVVVVVVAAAAAAAAAAAAABVVVVVVVVVVVVVVVVVVQAAAAAAAAAAAAAVVVVVVVVVVVVVVVVVVQAAAAAAAAAAAAAFVVVVVVVVVVVVVVVVVAAAAAAAAAAAAAABVVVVVVVVVVVVVVVVVAAAAAAAAAAAAAAFVVVVVVVVVVVVVVVVUAAAAAAAAAAAAAABVVVVVVVVVVVVVVVVQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACqqAAAAAAAAAAAAAAAAAAAAAAAAACqgKqqqqAAAAAACqqoAAAAAAAAAAAAAACqoKqqqqgAAAAACqqqAAAAAAAAAAAAAAKqqqqqqqqgAAAAKqqqAAAAAAAAAAAAAKqqqqqqqqqgAAACqqqqAAAAAAAAAAAAAKqqqqqqqqqoAAAKqqqqgAAAAAAAAAAAAKqqqqqqqqqoAAAKqqqqgAAAAAAAAAAAAKqqqqqAKqqqAAAKqAKqgAAAAAAAAAAAAIACqqoAAqqqAAAKqAKqgAAAAAAAAAAAAAAAqqAqgKqqoAAKqAKqgAAAAAAAAAAAAAqoAAAqqCqqoAAKqAKqgAAAAAAAAAAAAAqqAAACACqqoAAKqAKqgAAAAAAAAAAAAACgAAAqoCqqoAAKqAKqgAAAAAAAAAAAAACqgAAqoCqqoAAAoAKqgAAAAAAAAAAAAACqgAAqoCqqoAAAAqqqgAAAAAAAAAAAAACqgAAqoCqqoAAACqqqgAAAAAAAAAAAAACqgAAqoCqqoAAACqqqAAAAAAAAAAAAAACqgAAqoCqqoAAACqqqAAAAAAAAAAAAAAAAAAAAACqqoAAACqqqAAAAAAAAAAAAAAAAAAAAACqqoAAACqqqAAAAAAAAAAAAAAAAAAAAACqqoAAACqqqAAAAAAAAAAAAAAAAqqAAACqqoAAACqqoAAAAAAAAAAAAAACqqqqAACqqoAAACqqAAAAAAAAAAAAAAACqqqqAAKqqAAAAAAAAAAAAAAAAAAAAAACqqqqAAKqoAAAAAAAAAAAAAAAAAAAAAACqqKqAACqgAAAAAAAAAAAAAAAAAAAAAAKqgKgAAAAAAAAAAAAAAAAAAAAAAAAAAAKqgqgAAAAAAAAAAAAAAAAAAAAAAAAAAAoAAqAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAqqAAAAAAAAAAAAAAAAAAAAAAAAAAAACgqoAAAAAAAAAAAAAAAAAAAAAAAAAAAACqqoAAAAAAAAAAAAAAAAAAAAAAAAAAAACqqoAAAAAAAAAAAAAAAAAAAAAAAAAAAACqoAAAAAAAAAAAAAAAAAAAAAAAAAAAAACgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAKqAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAqqAAAAAAAAAAAAAAAAAAAAAAAAAAAAAqqqAAAAAAAAAAAAAAAAAAAAAAAAAAAACqqAAAAAAAAAAAAAAAAAAAAAAAAAAAAAKqgCgAAAAAAAAAAAAAAAAAAAAAAAIAKKqAKqAAAAAAAAAAAAAAAAAAAAAAAAKqqqgAKqAAAAAAAAAAAAAAAAAAAAAAAAKqqoAAKqAAAAAAAAAAAAAAAAAAAAAAAAAAAAACqqAAAAAAAAAAAAAAAAAAAAAAAAAAAAAqqgAAAAAAAAAAAAAAAAAAAAAAAAAAAACqqAAAAAAAAAAAAAAAAAAAAAAAAAAAACqqoAAAAAAAAAAAAAAAAAAAAAAAAAAAqqqqgAAAAAAAAAAAAAAAAA";

// Camera sits on +x/+z, so the monumental seating is the -x/-z diagonal.
export const EMBLEM_ANG = Math.PI * 1.25;
export const EMBLEM_ANG_HALF = 0.34;

let decodedMask = null;

function decodeMask() {
  if (decodedMask) return decodedMask;
  const bin = atob(EMBLEM_MASK_B64);
  const out = new Uint8Array(EMBLEM_W * EMBLEM_H);
  let p = 0;
  for (let i = 0; i < bin.length && p < out.length; i++) {
    const b = bin.charCodeAt(i);
    out[p++] = (b >> 6) & 3;
    if (p < out.length) out[p++] = (b >> 4) & 3;
    if (p < out.length) out[p++] = (b >> 2) & 3;
    if (p < out.length) out[p++] = b & 3;
  }
  decodedMask = out;
  return out;
}

export function angDelta(a, b) {
  let d = a - b;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  return d;
}

export function emblemUV(ang, tier, tierMax) {
  const u = 0.5 + angDelta(ang, EMBLEM_ANG) / (2 * EMBLEM_ANG_HALF);
  const v = (tier + 0.5) / tierMax;
  return { u, v };
}

export function sampleEmblem(u, v) {
  if (u < 0 || u > 1 || v < 0 || v > 1) return 0;
  const mask = decodeMask();
  const x = Math.min(EMBLEM_W - 1, Math.max(0, (u * EMBLEM_W) | 0));
  const y = Math.min(EMBLEM_H - 1, Math.max(0, ((1 - v) * EMBLEM_H) | 0));
  return mask[y * EMBLEM_W + x];
}

export function seatEmblemInk(ang, tier, arc, rMid, tierMax) {
  const halfAng = (arc / Math.max(1, rMid)) * 0.5;
  let ink = 0;
  for (let ia = -1; ia <= 1; ia++) {
    for (let it = 0; it <= 2; it++) {
      const { u, v } = emblemUV(ang + ia * halfAng, tier + it * 0.35, tierMax);
      const s = sampleEmblem(u, v);
      if (s) ink = s;
      if (ink === 2) return 2;
    }
  }
  return ink;
}

function paintWeatheredCanvas() {
  const scale = 3;
  const canvas = document.createElement("canvas");
  canvas.width = EMBLEM_W * scale;
  canvas.height = EMBLEM_H * scale;
  const ctx = canvas.getContext("2d");
  const img = ctx.createImageData(canvas.width, canvas.height);
  const data = img.data;
  const mask = decodeMask();
  for (let y = 0; y < EMBLEM_H; y++) {
    for (let x = 0; x < EMBLEM_W; x++) {
      const ink = mask[y * EMBLEM_W + x];
      if (!ink) continue;
      for (let oy = 0; oy < scale; oy++) {
        for (let ox = 0; ox < scale; ox++) {
          const px = x * scale + ox;
          const py = y * scale + oy;
          const n = ((px * 13 + py * 7 + ink * 19) % 11) / 11;
          const i = (py * canvas.width + px) * 4;
          if (ink === 1) {
            data[i] = 158 + n * 62;
            data[i + 1] = 108 + n * 48;
            data[i + 2] = 32 + n * 28;
          } else {
            data[i] = 226 + n * 22;
            data[i + 1] = 222 + n * 20;
            data[i + 2] = 208 + n * 18;
          }
          data[i + 3] = 255;
        }
      }
    }
  }
  ctx.putImageData(img, 0, 0);
  return canvas;
}

export function makeEmblemTexture() {
  const tex = new THREE.CanvasTexture(paintWeatheredCanvas());
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

function pushTri(pos, nrm, uv, a, b, c, na, nb, nc, ua, ub, uc) {
  pos.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
  nrm.push(na[0], na[1], na[2], nb[0], nb[1], nb[2], nc[0], nc[1], nc[2]);
  uv.push(ua[0], ua[1], ub[0], ub[1], uc[0], uc[1]);
}

function pushQuad(pos, nrm, uv, p0, p1, p2, p3, n, uv0, uv1, uv2, uv3) {
  pushTri(pos, nrm, uv, p0, p1, p2, n, n, n, uv0, uv1, uv2);
  pushTri(pos, nrm, uv, p0, p2, p3, n, n, n, uv0, uv2, uv3);
}

function cornerUV(x, z, tier, tierMax, radialT) {
  const ang = Math.atan2(z, x);
  const u = 0.5 + angDelta(ang, EMBLEM_ANG) / (2 * EMBLEM_ANG_HALF);
  const v = (tier + radialT) / tierMax;
  return [u, v];
}

// One mesh of seat-hugging quads: treads + inner risers follow each intact
// terrace so the stencil breaks with collapsed stone and aisle stairs.
export function buildEmblemEtchMesh(terraceSlots, tierMax) {
  const pos = [];
  const nrm = [];
  const uv = [];
  let quads = 0;

  for (const s of terraceSlots) {
    if (!s.intact) continue;
    const dAng = angDelta(s.ang, EMBLEM_ANG);
    if (Math.abs(dAng) > EMBLEM_ANG_HALF + 0.06) continue;
    if (!s.ink) continue;

    const r = Math.hypot(s.x, s.z) || 1;
    const rx = s.x / r;
    const rz = s.z / r;
    const tx = -rz;
    const tz = rx;
    const hw = s.sx * 0.49;
    const hd = s.sz * 0.46;
    const yTop = s.y + s.sy * 0.5 + 0.03;
    const yBot = s.y - s.sy * 0.5 + 0.02;

    const innerR = r - hd;
    const outerR = r + hd;
    const ix = rx * innerR;
    const iz = rz * innerR;
    const ox = rx * outerR;
    const oz = rz * outerR;

    const t0 = [ix - tx * hw, yTop, iz - tz * hw];
    const t1 = [ix + tx * hw, yTop, iz + tz * hw];
    const t2 = [ox + tx * hw, yTop, oz + tz * hw];
    const t3 = [ox - tx * hw, yTop, oz - tz * hw];
    pushQuad(
      pos, nrm, uv, t0, t1, t2, t3, [0, 1, 0],
      cornerUV(t0[0], t0[2], s.tier, tierMax, 0.18),
      cornerUV(t1[0], t1[2], s.tier, tierMax, 0.18),
      cornerUV(t2[0], t2[2], s.tier, tierMax, 0.82),
      cornerUV(t3[0], t3[2], s.tier, tierMax, 0.82)
    );

    const inset = 0.035;
    const fx = rx * (innerR - inset);
    const fz = rz * (innerR - inset);
    const r0 = [fx - tx * hw, yBot, fz - tz * hw];
    const r1 = [fx + tx * hw, yBot, fz + tz * hw];
    const r2 = [fx + tx * hw, yTop, fz + tz * hw];
    const r3 = [fx - tx * hw, yTop, fz - tz * hw];
    const inward = [-rx, 0, -rz];
    pushQuad(
      pos, nrm, uv, r0, r1, r2, r3, inward,
      cornerUV(r0[0], r0[2], s.tier, tierMax, 0.08),
      cornerUV(r1[0], r1[2], s.tier, tierMax, 0.08),
      cornerUV(r2[0], r2[2], s.tier, tierMax, 0.42),
      cornerUV(r3[0], r3[2], s.tier, tierMax, 0.42)
    );
    quads += 2;
  }

  if (!quads) return null;

  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute("normal", new THREE.Float32BufferAttribute(nrm, 3));
  geo.setAttribute("uv", new THREE.Float32BufferAttribute(uv, 2));

  const map = makeEmblemTexture();
  const mat = new THREE.MeshStandardMaterial({
    map,
    emissive: 0xffffff,
    emissiveMap: map,
    emissiveIntensity: 0.26,
    roughness: 0.74,
    metalness: 0.2,
    fog: false,
    transparent: true,
    alphaTest: 0.4,
    side: THREE.DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });

  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = "colosseum-ape-etch";
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  mesh.frustumCulled = false;
  mesh.matrixAutoUpdate = false;
  mesh.updateMatrix();
  mesh.userData.quads = quads;
  return mesh;
}
