import type { IndexedMemory, MemoryIndex } from "../index/index.js";

/** D-84: any note Memoir saved counts; an outside edit is never trusted, whatever it claims. */
export function isTrusted(note: IndexedMemory): boolean {
  return note.writer !== "external";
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
