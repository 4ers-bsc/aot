import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { MatchSimulation, sanitizeSkin } from "../../shared/sim/engine.js";

function duelWithSkins(aSkin, bSkin) {
  const sim = new MatchSimulation({
    matchId: "33333333-3333-3333-3333-333333333333",
    seed: "skin-seed",
    durationSec: 300,
    maxPlayers: 2,
  });
  sim.addPlayer({ id: "a", seat: 1, name: "A", skin: aSkin });
  sim.addPlayer({ id: "b", seat: 2, name: "B", skin: bSkin });
  return sim;
}

describe("player skins", () => {
  it("includes each player's skin on snapshot()", () => {
    const sim = duelWithSkins(2, 4);
    const snap = sim.snapshot();
    const byId = Object.fromEntries(snap.players.map((p) => [p.id, p.skin]));
    assert.equal(byId.a, 2);
    assert.equal(byId.b, 4);
  });

  it("falls back to skin 1 for missing or invalid values", () => {
    assert.equal(sanitizeSkin(undefined), 1);
    assert.equal(sanitizeSkin(null), 1);
    assert.equal(sanitizeSkin(0), 1);
    assert.equal(sanitizeSkin(5), 1);
    assert.equal(sanitizeSkin("knight"), 1);
    assert.equal(sanitizeSkin("2"), 2);
    assert.equal(sanitizeSkin(3), 3);

    const sim = new MatchSimulation({
      matchId: "44444444-4444-4444-4444-444444444444",
      seed: "skin-fallback",
      durationSec: 300,
      maxPlayers: 2,
    });
    sim.addPlayer({ id: "missing", seat: 1, name: "M" });
    sim.addPlayer({ id: "bad", seat: 2, name: "B", skin: 99 });
    const snap = sim.snapshot();
    const byId = Object.fromEntries(snap.players.map((p) => [p.id, p.skin]));
    assert.equal(byId.missing, 1);
    assert.equal(byId.bad, 1);
  });

  it("preserves skin across serialize() / restore()", () => {
    const sim = duelWithSkins(3, "4");
    const saved = JSON.parse(JSON.stringify(sim.serialize()));
    assert.equal(saved.players.find((p) => p.id === "a").skin, 3);
    assert.equal(saved.players.find((p) => p.id === "b").skin, 4);
    const restored = MatchSimulation.restore(saved);
    assert.equal(restored.players.get("a").skin, 3);
    assert.equal(restored.players.get("b").skin, 4);
    const snap = restored.snapshot();
    const byId = Object.fromEntries(snap.players.map((p) => [p.id, p.skin]));
    assert.equal(byId.a, 3);
    assert.equal(byId.b, 4);
  });

  it("fills a missing restored skin and accepts a later valid update", () => {
    const sim = duelWithSkins(2, 2);
    const saved = JSON.parse(JSON.stringify(sim.serialize()));
    delete saved.players[0].skin;
    saved.players[1].skin = "nope";
    const restored = MatchSimulation.restore(saved);
    assert.equal(restored.players.get("a").skin, 1);
    assert.equal(restored.players.get("b").skin, 1);
    restored.setSkin("a", 4);
    restored.setSkin("b", "3");
    assert.equal(restored.snapshot().players.find((p) => p.id === "a").skin, 4);
    assert.equal(restored.snapshot().players.find((p) => p.id === "b").skin, 3);
  });
});
