import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { pushRemoteSnapshot, interpolateRemote, INTERP_DELAY_MS } from "../../src/net/interp.js";

describe("remote opponent interpolation", () => {
  it("lerps between buffered snapshots at the interpolation delay", () => {
    const buf = [];
    pushRemoteSnapshot(buf, { t: 1000, x: 0, z: 0, facing: 0 });
    pushRemoteSnapshot(buf, { t: 1050, x: 10, z: 0, facing: 0 });
    const pose = interpolateRemote(buf, 1050 + INTERP_DELAY_MS - 25);
    assert.ok(pose.x > 4 && pose.x < 6, `x ${pose.x}`);
  });

  it("clamps extrapolation when a packet is late", () => {
    const buf = [];
    pushRemoteSnapshot(buf, { t: 1000, x: 0, z: 0, facing: 0 });
    pushRemoteSnapshot(buf, { t: 1050, x: 5, z: 0, facing: 0 });
    const pose = interpolateRemote(buf, 2000);
    assert.ok(pose.x < 5 + 20, `extrapolated x ${pose.x} should stay clamped`);
    assert.ok(pose.x > 5);
  });
});
