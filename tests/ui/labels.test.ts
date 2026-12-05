import { describe, expect, it } from "vitest";
import { HEURISTIC_LABELS } from "../../src/safety/heuristic.js";
import { KNOWN_LABELS, secretFix, whyHeld } from "../../src/ui/labels.js";

describe("Why it was held", () => {
  it("has one plain sentence for every label the checks can store", () => {
    for (const label of HEURISTIC_LABELS) {
      expect(KNOWN_LABELS).toContain(label);
      expect(whyHeld(label)).toMatch(/^It .+\.$/u);
    }
  });

  it("names unknown labels and secret families without a score or a value", () => {
    expect(whyHeld("secret:github")).toBe(
      "It looks like it contains a secret (github).",
    );
    expect(whyHeld("new-rule")).toBe(`Memoir's checks marked it "new-rule".`);
    expect(secretFix(["secret:github", "secret:aws"])).toContain(
      "(github, aws)",
    );
  });
});
