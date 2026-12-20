import type { IndexedMemory, MemoryIndex } from "../index/index.js";
import { isTrusted } from "./trusted.js";

export interface HandoffSelection {
  readonly handoff?: IndexedMemory;
  /** True when no handoff matches the current branch and this is the latest other-branch one. */
  readonly otherBranch: boolean;
}

/**
 * The one handoff lookup used by get_project, memoir context, memoir continue, Ask and
 * replacement on save, so a task resumes the same way however it is asked for.
 *
 * Order: an active handoff on this branch; then, with `includeFlagged`, a flagged one on this
 * branch; then a legacy handoff with no branch; then the newest handoff on another branch.
 * `exactBranchOnly` stops after the branch match. Notes edited outside Memoir never count.
 */
export function selectHandoff(
  index: MemoryIndex,
  project: string,
  branch: string | undefined,
  { exactBranchOnly = false, includeFlagged = false } = {},
): HandoffSelection {
  if (exactBranchOnly && branch === undefined) return { otherBranch: false };
  const filter = {
    project,
    tags: ["handoff"],
    limit: 50,
    ...(includeFlagged ? {} : { status: "active" as const }),
  };
  let flaggedExact: IndexedMemory | undefined;
  let legacy: IndexedMemory | undefined;
  let newest: IndexedMemory | undefined;
  // shortcut: reads every handoff in the project when no active one matches; fine while a project holds hundreds, not tens of thousands.
  for (let cursor: string | undefined; ;) {
    const page = index.list({ ...filter, cursor });
    for (const note of page.items) {
      if (!isTrusted(note)) continue;
      newest ??= note;
      if (note.git_branch === branch) {
        if (note.status === "active")
          return { handoff: note, otherBranch: false };
        flaggedExact ??= note;
      } else if (note.git_branch === undefined) legacy ??= note;
    }
    if (page.nextCursor === null) break;
    cursor = page.nextCursor;
  }
  if (flaggedExact) return { handoff: flaggedExact, otherBranch: false };
  if (exactBranchOnly) return { otherBranch: false };
  if (legacy) return { handoff: legacy, otherBranch: false };
  return newest
    ? { handoff: newest, otherBranch: true }
    : { otherBranch: false };
}

/** Home follows save time across projects, without D-113's branch preference. */
export function selectLatestHandoff(
  index: MemoryIndex,
): IndexedMemory | undefined {
  let cursor: string | undefined;
  do {
    const page = index.list({ tags: ["handoff"], limit: 50, cursor });
    const handoff = page.items.find(isTrusted);
    if (handoff) return handoff;
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return undefined;
}

/** The active handoff a new one on `branch` replaces (D-87): same branch only, never a fallback. */
export function previousHandoff(
  index: MemoryIndex,
  project: string,
  branch: string | undefined,
): IndexedMemory | undefined {
  const { handoff, otherBranch } = selectHandoff(index, project, branch);
  return handoff &&
    !otherBranch &&
    handoff.git_branch === branch &&
    handoff.status === "active"
    ? handoff
    : undefined;
}
