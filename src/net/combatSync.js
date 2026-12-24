// Client-side helpers for authoritative PvP shot / cooldown reconciliation.
// Kept free of DOM and Three.js so Node tests can cover the rules directly.

export const LOCAL_SHOT_PENDING_MS = 2000;
export const LOCAL_DASH_PENDING_MS = 800;

// The local client already renders its own ranged shots on fire. Replaying the
// server `shot` event would draw a second tracer / muzzle flash / gunshot.
export function skipLocalShotReplay(attIsLocal) {
  return !!attIsLocal;
}

// Snapshots that left the server before it processed the local shot still
// report cooldown 0. Keep the optimistic local cooldown until the shot is
// acknowledged (seq caught up, or the pending window expires).
export function mergeAuthoritativeCooldown({
  localCd,
  serverCd,
  snapshotSeq,
  pendingShotSeq,
  pendingUntil,
  nowMs,
} = {}) {
  const server = Math.max(0, Number(serverCd) || 0);
  const local = Math.max(0, Number(localCd) || 0);
  const now = Number(nowMs) || 0;
  const pending = pendingUntil != null && now < pendingUntil;
  const seq = Number(snapshotSeq);
  const pendingSeq = Number(pendingShotSeq);
  const staleSeq = Number.isFinite(pendingSeq) && pendingSeq > 0
    && Number.isFinite(seq) && seq < pendingSeq;
  if ((pending || staleSeq) && server <= 0 && local > 0) return local;
  return server;
}

export function mergeDashCooldown({
  localCd,
  serverCd,
  lastLocalDashAt,
  nowMs,
  holdMs = LOCAL_DASH_PENDING_MS,
} = {}) {
  const server = Math.max(0, Number(serverCd) || 0);
  const local = Math.max(0, Number(localCd) || 0);
  const dashedAt = Number(lastLocalDashAt) || 0;
  const now = Number(nowMs) || 0;
  if (local > server && server <= 0 && dashedAt > 0 && now - dashedAt < holdMs) {
    return local;
  }
  return server;
}
