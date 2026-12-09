import { describe, expect, it } from "vitest";
import type { IndexedMemory, MemoryIndex } from "../../src/index/index.js";
import { trustedBrief, trustedInstructions } from "../../src/tools/trusted.js";

// Newest first, like the real index; pages of `limit` with a numeric cursor.
function fakeIndex(notes: Partial<IndexedMemory>[]): MemoryIndex {
  return {
    list({
      tags,
      limit,
      cursor,
    }: {
      tags: string[];
      limit: number;
      cursor?: string;
    }) {
      const matching = notes.filter((n) => n.tags?.includes(tags[0]));
      const start = Number(cursor ?? 0);
      const items = matching.slice(start, start + limit);
      const next =
        start + limit < matching.length ? String(start + limit) : null;
      return { items, nextCursor: next };
    },
  } as unknown as MemoryIndex;
}

const toolNotes = (tag: string, count: number) =>
  Array.from({ length: count }, (_, i) => ({
    id: `tool-${i}`,
    tags: [tag],
    writer: "workbench",
  }));

describe("trusted selection", () => {
  it("keeps the user's brief behind many newer tool briefs", () => {
    const index = fakeIndex([
      ...toolNotes("brief", 150),
      { id: "user-brief", tags: ["brief"], writer: "user" },
    ]);
    expect(trustedBrief(index, "garden")?.id).toBe("user-brief");
  });

  it("keeps every user rule and caps tool suggestions at 50", () => {
    const index = fakeIndex([
      ...toolNotes("instruction", 120),
      { id: "user-rule", tags: ["instruction"], writer: "user" },
    ]);
    const ids = trustedInstructions(index, "garden", false).map((n) => n.id);
    expect(ids).toContain("user-rule");
    expect(ids).toHaveLength(51);
  });
});
