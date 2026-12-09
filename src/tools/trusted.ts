import type { IndexedMemory, MemoryIndex } from "../index/index.js";

/** D-84: any note Memoir saved counts; an outside edit is never trusted, whatever it claims. */
export function isTrusted(note: IndexedMemory): boolean {
  return note.writer !== "external";
}

/** D-85: user-written instructions, and tool-written ones the user confirmed. */
export function isUserConfirmedInstruction(note: IndexedMemory): boolean {
  return (
    note.writer === "user" ||
    (note.confirmed_by !== undefined && note.confirmed_at !== undefined)
  );
}

// Briefs and instructions are capped at 1,500 characters each, so reading them all is cheap.
// Paging first and preferring user entries second would let newer tool notes hide a user decision.
function allTrusted(
  index: MemoryIndex,
  project: string,
  tag: string,
): IndexedMemory[] {
  const notes: IndexedMemory[] = [];
  let cursor: string | undefined;
  do {
    const page = index.list({ project, tags: [tag], limit: 100, cursor });
    notes.push(...page.items.filter((note) => isTrusted(note)));
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return notes;
}

/**
 * The project's current brief: the newest one the user wrote or promoted;
 * a tool's brief only when there is none (D-85), so a tool can't push the user's aside.
 */
export function trustedBrief(
  index: MemoryIndex,
  project: string,
): IndexedMemory | undefined {
  const briefs = allTrusted(index, project, "brief");
  return briefs.find(isUserConfirmedInstruction) ?? briefs[0];
}

/**
 * Trusted instructions for a project, then `global`'s when `withGlobal`; newest first.
 * User and confirmed entries are always kept; tool suggestions fill up to 50 per scope.
 */
export function trustedInstructions(
  index: MemoryIndex,
  project: string,
  withGlobal: boolean,
): IndexedMemory[] {
  const scopes =
    withGlobal && project !== "global" ? [project, "global"] : [project];
  return scopes.flatMap((scope) => {
    let suggestions = 0;
    return allTrusted(index, scope, "instruction").filter(
      (note) => isUserConfirmedInstruction(note) || suggestions++ < 50,
    );
  });
}

export interface SplitInstructions {
  readonly confirmed: IndexedMemory[];
  readonly agent: IndexedMemory[];
}

/** Instructions split by trust: user/confirmed first, unconfirmed tool-written second. */
export function splitInstructions(
  notes: readonly IndexedMemory[],
): SplitInstructions {
  return {
    confirmed: notes.filter(isUserConfirmedInstruction),
    agent: notes.filter((note) => !isUserConfirmedInstruction(note)),
  };
}
