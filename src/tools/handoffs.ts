import type { IndexedMemory, MemoryIndex } from "../index/index.js";

export interface HandoffSelection {
  readonly handoff?: IndexedMemory;
  /** True when no handoff matches the current branch and this is the latest other-branch one. */
  readonly otherBranch: boolean;
}

/** The active handoff for a branch, then an unstamped legacy one, then the latest other-branch one. */
export function selectHandoff(
  index: MemoryIndex,
  project: string,
  branch: string | undefined,
): HandoffSelection {
  const handoffs = index.list({
    project,
    tags: ["handoff"],
    status: "active",
    limit: 20,
  }).items;
  const exact = handoffs.find((note) => note.git_branch === branch);
  if (exact) return { handoff: exact, otherBranch: false };
  const legacy = handoffs.find((note) => note.git_branch === undefined);
  if (legacy) return { handoff: legacy, otherBranch: false };
  return handoffs.length > 0
    ? { handoff: handoffs[0], otherBranch: true }
    : { otherBranch: false };
}
