import type { IndexedMemory, MemoryIndex } from "../index/index.js";

export interface HandoffSelection {
  readonly handoff?: IndexedMemory;
  /** True when no handoff matches the current branch and this is the latest other-branch one. */
  readonly otherBranch: boolean;
}

/** The active handoff for a branch, with legacy and other-branch fallbacks for explicit reads. */
export function selectHandoff(
  index: MemoryIndex,
  project: string,
  branch: string | undefined,
  { exactBranchOnly = false } = {},
): HandoffSelection {
  if (exactBranchOnly && branch === undefined) return { otherBranch: false };
  const filter = {
    project,
    tags: ["handoff"],
    status: "active" as const,
    limit: 20,
  };
  const first = index.list(filter);
  let page = first;
  for (;;) {
    const exact = page.items.find((note) => note.git_branch === branch);
    if (exact) return { handoff: exact, otherBranch: false };
    // Look past the first page so the current branch's handoff wins over a fallback.
    if (branch === undefined || page.nextCursor === null) break;
    page = index.list({ ...filter, cursor: page.nextCursor });
  }
  if (exactBranchOnly) return { otherBranch: false };
  const handoffs = first.items;
  const legacy = handoffs.find((note) => note.git_branch === undefined);
  if (legacy) return { handoff: legacy, otherBranch: false };
  return handoffs.length > 0
    ? { handoff: handoffs[0], otherBranch: true }
    : { otherBranch: false };
}
