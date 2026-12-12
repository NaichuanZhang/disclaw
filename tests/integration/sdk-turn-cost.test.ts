import { describe, it, expect } from "vitest";
import { computeTurnCost } from "../../src/sdk/turn-cost.js";

describe("computeTurnCost", () => {
  it("is the delta of the cumulative total within one child", () => {
    expect(computeTurnCost(1.5, 0)).toBeCloseTo(1.5);
    expect(computeTurnCost(2.25, 1.5)).toBeCloseTo(0.75);
  });

  it("does not re-report the resumed transcript when seeded with the stored baseline", () => {
    // Child respawned and resumed: its cumulative already includes the earlier $45.
    expect(computeTurnCost(45.43, 45.07)).toBeCloseTo(0.36);
  });

  it("treats a cumulative below the baseline as a counter reset", () => {
    expect(computeTurnCost(0.4, 45)).toBeCloseTo(0.4);
  });

  it("returns 0 for a missing or non-finite total", () => {
    expect(computeTurnCost(0, 3)).toBe(0);
    expect(computeTurnCost(Number.NaN, 3)).toBe(0);
    expect(computeTurnCost(2, Number.NaN)).toBeCloseTo(2);
  });
});
