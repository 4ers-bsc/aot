// Remote-opponent interpolation for authoritative PvP.
// Snapshots arrive at 20 Hz; rendering runs at 60–144 Hz. Buffer recent poses
// and draw ~80 ms in the past so motion stays continuous, with a short
// clamped extrapolation when a packet is late.

export const INTERP_DELAY_MS = 80;
export const EXTRAP_MAX_MS = 120;
export const SNAP_BUF_MAX = 16;
export const TELEPORT_DIST = 6;

function lerpAngle(a, b, t) {
  let d = b - a;
  d = Math.atan2(Math.sin(d), Math.cos(d));
  return a + d * t;
}

export function pushRemoteSnapshot(buf, sample) {
  if (!buf || !sample) return buf;
  const t = Number(sample.t);
  if (!Number.isFinite(t)) return buf;
  const next = {
    t,
    x: Number(sample.x) || 0,
    z: Number(sample.z) || 0,
    facing: Number(sample.facing) || 0,
  };
  if (buf.length && t < buf[buf.length - 1].t) return buf;
  if (buf.length && t === buf[buf.length - 1].t) {
    buf[buf.length - 1] = next;
    return buf;
  }
  buf.push(next);
  while (buf.length > SNAP_BUF_MAX) buf.shift();
  return buf;
}

export function interpolateRemote(buf, nowMs, delayMs = INTERP_DELAY_MS) {
  if (!buf || !buf.length) return null;
  const renderAt = (Number(nowMs) || 0) - delayMs;
  if (buf.length === 1 || renderAt <= buf[0].t) {
    const s = buf[0];
    return { x: s.x, z: s.z, facing: s.facing };
  }
  for (let i = 1; i < buf.length; i++) {
    if (buf[i].t >= renderAt) {
      const a = buf[i - 1];
      const b = buf[i];
      const span = Math.max(1e-3, b.t - a.t);
      const u = Math.max(0, Math.min(1, (renderAt - a.t) / span));
      return {
        x: a.x + (b.x - a.x) * u,
        z: a.z + (b.z - a.z) * u,
        facing: lerpAngle(a.facing, b.facing, u),
      };
    }
  }
  const last = buf[buf.length - 1];
  const prev = buf[buf.length - 2];
  const extra = Math.min(EXTRAP_MAX_MS, Math.max(0, renderAt - last.t));
  const span = Math.max(1e-3, last.t - prev.t);
  return {
    x: last.x + ((last.x - prev.x) / span) * extra,
    z: last.z + ((last.z - prev.z) / span) * extra,
    facing: last.facing,
  };
}
