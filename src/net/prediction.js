// Client-side movement prediction helpers for authoritative PvP.
//
// The authoritative server (shared/sim/engine.js) moves each fighter from the
// last input it received, in 50 ms ticks. The local client moves its own
// fighter immediately, then used to be pulled toward each (delayed) snapshot,
// which dragged the player backwards while moving.
//
// With a server that echoes the last processed input sequence per player
// (snapshot row.seq), the client instead:
//   1. records every intent it hands to the network, stamped with seq + time,
//   2. on each snapshot, takes the authoritative position and movement state,
//   3. re-simulates its own movement from there up to "now", using the inputs
//      the server had not yet acknowledged, and
//   4. eases the rendered position toward that predicted position.
// Without row.seq (older server) the caller keeps the previous correction.

import {
  PLAYER_SPEED, BODY_R, RIVER_SLOW, MAP_LIMIT, TICK_DT,
  DASH_SPEED, DASH_DURATION, DASH_COOLDOWN,
} from "../../shared/sim/constants.js";
import { inRiver, collidesSolid, collidesFish } from "../../shared/sim/arena.js";

const HISTORY_MS = 4000;

function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

export function createInputLog() {
  const entries = []; // { t, seq, intent }
  return {
    record(intent, t = performance.now(), seq = 0) {
      entries.push({ t, seq: Number(seq) || 0, intent: { ...intent } });
      while (entries.length && t - entries[0].t > HISTORY_MS) entries.shift();
    },
    clear() { entries.length = 0; },
    get size() { return entries.length; },
    first() { return entries[0] || null; },
    // Input in effect at client-timeline moment ts (the latest recorded at or before ts).
    at(ts) {
      for (let i = entries.length - 1; i >= 0; i--) {
        if (entries[i].t <= ts) return entries[i];
      }
      return null;
    },
    bySeq(seq) {
      const want = Number(seq) || 0;
      if (!want) return null;
      for (let i = entries.length - 1; i >= 0; i--) {
        if (entries[i].seq === want) return entries[i];
      }
      return null;
    },
    afterSeq(seq) {
      const ack = Number(seq) || 0;
      return entries.filter((e) => e.seq > ack);
    },
  };
}

function blocked(arena, x, z, tSec) {
  return collidesSolid(arena, x, z, BODY_R) || collidesFish(arena, x, z, BODY_R, tSec);
}

function tryStep(arena, p, nx, nz, tSec) {
  nx = clamp(nx, -MAP_LIMIT, MAP_LIMIT);
  nz = clamp(nz, -MAP_LIMIT, MAP_LIMIT);
  if (!blocked(arena, nx, nz, tSec)) { p.x = nx; p.z = nz; return; }
  if (!blocked(arena, nx, p.z, tSec)) { p.x = nx; return; }
  if (!blocked(arena, p.x, nz, tSec)) { p.z = nz; }
}

// Mirror of MatchSimulation._move for one fighter and one tick.
export function stepMovement(arena, p, inp, dt, tSec) {
  if (!inp) return;
  if (inp.dash && p.dashCd <= 0 && p.dashLeft <= 0) {
    let dx = inp.moveX, dz = inp.moveZ;
    let len = Math.hypot(dx, dz);
    if (len < 1e-4) { dx = Math.sin(p.facing); dz = Math.cos(p.facing); len = 1; }
    p.dashX = dx / len; p.dashZ = dz / len;
    p.dashLeft = DASH_DURATION;
    p.dashCd = DASH_COOLDOWN;
  }
  if (p.dashLeft > 0) {
    const step = DASH_SPEED * dt;
    tryStep(arena, p, p.x + p.dashX * step, p.z + p.dashZ * step, tSec);
    p.facing = Math.atan2(p.dashX, p.dashZ);
    return;
  }
  let mx = inp.moveX, mz = inp.moveZ;
  const mag = Math.hypot(mx, mz);
  if (mag < 1e-4) return;
  if (mag > 1) { mx /= mag; mz /= mag; }
  const slow = inRiver(arena, p.x, p.z) ? RIVER_SLOW : 1;
  const step = PLAYER_SPEED * slow * dt;
  tryStep(arena, p, p.x + mx * step, p.z + mz * step, tSec);
  p.facing = Math.atan2(mx, mz);
}

function tickCooldowns(p, dt) {
  p.dashCd = Math.max(0, p.dashCd - dt);
  if (p.dashLeft > 0) p.dashLeft = Math.max(0, p.dashLeft - dt);
}

// Re-simulate local movement from the snapshot state forward to "now".
//   snapshotAt: client time the snapshot arrived.
//   rttMs: estimated round trip. An input recorded at client time t is
//          acknowledged in a snapshot that arrives about t + rtt later, so
//          unacknowledged inputs are those recorded after snapshotAt - rtt
//          (or, when seq is present, those with seq > row.seq).
// Replay continues through nowMs. The previous mapping used
//   cursor = snapshotAt - rtt/2, end = nowMs - rtt/2
// which replayed 0 ms at snapshot arrival and snapped the fighter back by 1 RTT.
export function predictFromSnapshot({ arena, row, snapT, log, snapshotAt, nowMs, rttMs }) {
  const p = {
    x: row.x, z: row.z,
    facing: typeof row.facing === "number" ? row.facing : 0,
    dashCd: Number(row.dashCd) || 0,
    dashLeft: Number(row.dl) || 0,
    dashX: Number(row.dx) || 0,
    dashZ: Number(row.dz) || 0,
  };
  const rtt = Math.max(0, Number(rttMs) || 0);
  const ackSeq = Number(row?.seq) || 0;
  const acked = ackSeq && log?.bySeq ? log.bySeq(ackSeq) : null;
  // Start at the acknowledged input's send time when we have it; otherwise
  // the snapshot describes a server state whose last input left ~rtt ago.
  let cursor = acked ? acked.t : (Number(snapshotAt) || 0) - rtt;
  const end = Number(nowMs) || 0;
  if (cursor > end) cursor = end;
  let tSec = Number(snapT) || 0;
  let guard = 0;
  while (cursor + TICK_DT * 1000 <= end + 1e-6 && guard++ < 80) {
    const next = cursor + TICK_DT * 1000;
    const e = log.at(next);
    tickCooldowns(p, TICK_DT);
    if (e) stepMovement(arena, p, e.intent, TICK_DT, tSec);
    cursor = next;
    tSec += TICK_DT;
  }
  const rest = (end - cursor) / 1000;
  if (rest > 1e-4 && rest < TICK_DT) {
    const e = log.at(end);
    if (e) {
      tickCooldowns(p, rest);
      stepMovement(arena, p, e.intent, rest, tSec);
    }
  }
  return p;
}
