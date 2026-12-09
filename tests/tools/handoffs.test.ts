import { expect, it } from "vitest";
import type { IndexedMemory, MemoryIndex } from "../../src/index/index.js";
import { selectHandoff } from "../../src/tools/handoffs.js";

// Newest first in pages of `limit`, with a numeric cursor, like the real index.
function fakeIndex(notes: Partial<IndexedMemory>[]): MemoryIndex {
  return {
    list({ limit, cursor }: { limit: number; cursor?: string }) {
      const start = Number(cursor ?? 0);
      const next = start + limit < notes.length ? String(start + limit) : null;
      return { items: notes.slice(start, start + limit), nextCursor: next };
    },
  } as unknown as MemoryIndex;
}

it("finds the current branch's handoff past the first page", () => {
  const notes = Array.from({ length: 21 }, (_, i) => ({
    id: `h${i}`,
    git_branch: `topic-${i}`,
  }));
  notes.push({ id: "mine", git_branch: "feature" });
  const picked = selectHandoff(fakeIndex(notes), "garden", "feature");
  expect(picked).toEqual({
    handoff: expect.objectContaining({ id: "mine" }),
    otherBranch: false,
  });
});
