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

/** The project's current brief: newest trusted, not superseded. */
export function trustedBrief(
  index: MemoryIndex,
  project: string,
): IndexedMemory | undefined {
  return index
    .list({ project, tags: ["brief"], limit: 20 })
    .items.find((note) => isTrusted(note));
}

/** Trusted instructions for a project, then `global`'s when `withGlobal`; newest first. */
export function trustedInstructions(
  index: MemoryIndex,
  project: string,
  withGlobal: boolean,
): IndexedMemory[] {
  const scopes =
    withGlobal && project !== "global" ? [project, "global"] : [project];
  return scopes.flatMap((scope) =>
    index
      .list({ project: scope, tags: ["instruction"], limit: 50 })
      .items.filter((note) => isTrusted(note)),
  );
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
