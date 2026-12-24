import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  skipLocalShotReplay,
  mergeAuthoritativeCooldown,
  mergeDashCooldown,
} from "../../src/net/combatSync.js";

describe("authoritative local shot replay", () => {
  it("never replays a shot event for the local player", () => {
    assert.equal(skipLocalShotReplay(true), true);
    assert.equal(skipLocalShotReplay(false), false);
  });
});

describe("authoritative weapon cooldown merge", () => {
  it("keeps the local pistol cooldown when a stale snapshot still reports 0", () => {
    const cd = mergeAuthoritativeCooldown({
      localCd: 0.82,
      serverCd: 0,
      snapshotSeq: 4,
      pendingShotSeq: 6,
      pendingUntil: 2000,
      nowMs: 1200,
    });
    assert.equal(cd, 0.82);
  });

  it("keeps the local sniper cooldown inside the pending shot window", () => {
    const cd = mergeAuthoritativeCooldown({
      localCd: 2.1,
      serverCd: 0,
      snapshotSeq: 10,
      pendingShotSeq: 10,
      pendingUntil: 3000,
      nowMs: 1500,
    });
    assert.equal(cd, 2.1);
  });

  it("accepts the server cooldown once the shot is acknowledged", () => {
    const cd = mergeAuthoritativeCooldown({
      localCd: 0.7,
      serverCd: 0.74,
      snapshotSeq: 8,
      pendingShotSeq: 6,
      pendingUntil: 2000,
      nowMs: 1200,
    });
    assert.equal(cd, 0.74);
  });

  it("lets a confirmed zero cooldown through after the pending window", () => {
    const cd = mergeAuthoritativeCooldown({
      localCd: 0.1,
      serverCd: 0,
      snapshotSeq: 20,
      pendingShotSeq: 6,
      pendingUntil: 1000,
      nowMs: 1500,
    });
    assert.equal(cd, 0);
  });
});

describe("authoritative dash cooldown merge", () => {
  it("does not let a stale snapshot clear a dash that just started locally", () => {
    const cd = mergeDashCooldown({
      localCd: 3.5,
      serverCd: 0,
      lastLocalDashAt: 1000,
      nowMs: 1100,
    });
    assert.equal(cd, 3.5);
  });
});
