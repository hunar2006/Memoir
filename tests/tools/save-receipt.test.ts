import { expect, it } from "vitest";
import { saveReceipt } from "../../src/tools/save-memory.js";

it("starts every save reply with a plain receipt (D-128)", () => {
  const note = { project: "lantern", status: "active" as const };
  expect(saveReceipt(note, [])).toBe("Saved to lantern");
  expect(
    saveReceipt(
      { ...note, tags: ["handoff"], git_branch: "feature/search" },
      [],
    ),
  ).toBe("Handoff saved to lantern on feature/search");
  expect(saveReceipt({ ...note, tags: ["handoff"] }, [])).toBe(
    "Handoff saved to lantern",
  );
  expect(saveReceipt(note, ["DUPLICATE"])).toBe(
    "Already saved, no duplicate created",
  );
  expect(saveReceipt({ ...note, status: "flagged" }, [])).toBe(
    "Saved to lantern with a warning, visible to your apps",
  );
  expect(saveReceipt(note, ["GIT_UNAVAILABLE", "INDEX_STALE"])).toBe(
    "Saved to lantern; search will show it after the index is rebuilt",
  );
});
