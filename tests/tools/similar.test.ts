import { describe, expect, it } from "vitest";
import { similarity } from "../../src/tools/similar.js";

describe("similarity", () => {
  it("scores 3 word shingles with Jaccard, ignoring case and punctuation", () => {
    expect(
      similarity("We use pnpm for every repo.", "we use PNPM, for every repo"),
    ).toBe(1);
    expect(similarity("one two", "one two")).toBe(0);
    expect(similarity("a b c d", "a b c e")).toBeCloseTo(1 / 3);
    expect(similarity("alpha beta gamma", "delta epsilon zeta")).toBe(0);
  });
});
