import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { generateArena, collidesSolid, collidesFish } from "../../shared/sim/arena.js";
import { PLAYER_SPEED, TICK_DT } from "../../shared/sim/constants.js";
import { createInputLog, predictFromSnapshot } from "../../src/net/prediction.js";

function openArena() {
  const arena = generateArena("pred-open");
  const clear = (x, z) => !collidesSolid(arena, x, z, 0.7) && !collidesFish(arena, x, z, 0.7, 0);
  for (let x = -20; x <= 20; x += 1) {
    for (let z = -20; z <= 20; z += 1) {
      if (clear(x, z) && clear(x + 8, z)) return { arena, x, z };
    }
  }
  return { arena, x: 0, z: 0 };
}

describe("client movement prediction", () => {
  it("replays unacknowledged inputs forward to now instead of snapping back by 1 RTT", () => {
    const { arena, x, z } = openArena();
    const log = createInputLog();
    const rttMs = 100;
    const snapshotAt = 1000;
    const nowMs = 1000;
    // Inputs sent over the last RTT have not been echoed yet.
    for (let i = 0; i < 4; i++) {
      log.record({ moveX: 1, moveZ: 0, dash: false }, snapshotAt - rttMs + i * 50, i + 1);
    }
    const row = { x, z, facing: 0, dashCd: 0, dl: 0, dx: 0, dz: 0, seq: 0 };
    const pred = predictFromSnapshot({
      arena, row, snapT: 1, log, snapshotAt, nowMs, rttMs,
    });
    const expected = PLAYER_SPEED * (rttMs / 1000);
    assert.ok(pred.x > x + expected * 0.6, `predicted x ${pred.x} should advance from ${x}`);
    assert.ok(Math.abs(pred.z - z) < 0.05);
  });

  it("replays only inputs with seq greater than the snapshot ack", () => {
    const { arena, x, z } = openArena();
    const log = createInputLog();
    log.record({ moveX: 1, moveZ: 0, dash: false }, 900, 1);
    log.record({ moveX: 1, moveZ: 0, dash: false }, 950, 2);
    log.record({ moveX: 0, moveZ: 1, dash: false }, 1000, 3);
    log.record({ moveX: 0, moveZ: 1, dash: false }, 1050, 4);
    const row = { x, z, facing: 0, dashCd: 0, dl: 0, dx: 0, dz: 0, seq: 2 };
    const pred = predictFromSnapshot({
      arena, row, snapT: 1, log, snapshotAt: 1050, nowMs: 1100, rttMs: 100,
    });
    assert.ok(pred.z > z + PLAYER_SPEED * TICK_DT * 0.8, `z ${pred.z} should follow unacked +Z inputs`);
    assert.ok(Math.abs(pred.x - x) < 0.2, `x ${pred.x} should not keep replaying already-acked +X inputs`);
  });
});
