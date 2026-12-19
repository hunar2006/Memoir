import { describe, expect, it } from "vitest";
import type { IndexedMemory, MemoryIndex } from "../../src/index/index.js";
import {
  previousHandoff,
  selectHandoff,
  selectLatestHandoff,
} from "../../src/tools/handoffs.js";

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

it("finds the latest eligible handoff even when newer outside edits fill a page", () => {
  const outside = Array.from({ length: 51 }, () => ({ writer: "external" }));
  const latest = { id: "latest", project: "orchard", status: "flagged" } as const;
  const older = { id: "older", project: "garden", status: "active" } as const;
  expect(selectLatestHandoff(fakeIndex([...outside, latest, older]))).toEqual(
    latest,
  );
  expect(selectLatestHandoff(fakeIndex(outside))).toBeUndefined();
});

describe("one handoff lookup for every surface", () => {
  // A fake index that honours the status filter, like the real one.
  const indexOf = (notes: Partial<IndexedMemory>[]) =>
    ({
      list({
        limit,
        cursor,
        status,
      }: {
        limit: number;
        cursor?: string;
        status?: string;
      }) {
        const rows = notes.filter((n) => !status || n.status === status);
        const start = Number(cursor ?? 0);
        const next = start + limit < rows.length ? String(start + limit) : null;
        return { items: rows.slice(start, start + limit), nextCursor: next };
      },
    }) as unknown as MemoryIndex;
  const note = (
    id: string,
    git_branch?: string,
    extra: Partial<IndexedMemory> = {},
  ): Partial<IndexedMemory> => ({
    id,
    status: "active",
    writer: "codex",
    ...(git_branch ? { git_branch } : {}),
    ...extra,
  });

  it("prefers an active branch match, then a flagged one only when asked", () => {
    const index = indexOf([
      note("flagged-mine", "feature", { status: "flagged" }),
      note("other", "main"),
    ]);
    expect(selectHandoff(index, "p", "feature")).toMatchObject({
      handoff: { id: "other" },
      otherBranch: true,
    });
    expect(
      selectHandoff(index, "p", "feature", { includeFlagged: true }),
    ).toMatchObject({ handoff: { id: "flagged-mine" }, otherBranch: false });
  });

  it("falls back to a legacy handoff before another branch, and ignores outside edits", () => {
    const index = indexOf([
      note("edited", "feature", { writer: "external" }),
      note("other", "main"),
      note("legacy"),
    ]);
    expect(selectHandoff(index, "p", "feature")).toMatchObject({
      handoff: { id: "legacy" },
      otherBranch: false,
    });
  });

  it("replaces only an active handoff on the same branch, however old", () => {
    const notes = Array.from({ length: 60 }, (_, i) =>
      note(`h${i}`, `topic-${i}`),
    );
    notes.push(note("mine", "feature"));
    expect(previousHandoff(indexOf(notes), "p", "feature")?.id).toBe("mine");
    expect(previousHandoff(indexOf(notes), "p", "nowhere")).toBeUndefined();
    expect(
      previousHandoff(indexOf([note("legacy")]), "p", "feature"),
    ).toBeUndefined();
  });
});
