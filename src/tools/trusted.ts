import type { IndexedMemory, MemoryIndex } from "../index/index.js";

type Kind = "brief" | "instruction";
const LABEL: Record<Kind, string> = {
  brief: "project-brief",
  instruction: "instruction",
};

/**
 * D-76, D-83: a brief or instruction counts only if the user wrote it or approved it from
 * review (flagged with its label). An outside edit is never trusted, whatever it claims.
 */
export function isTrusted(note: IndexedMemory, kind: Kind): boolean {
  if (note.writer === "external") return false;
  return (
    note.writer === "user" ||
    (note.status === "flagged" && note.flags.includes(LABEL[kind]))
  );
}

/** The project's current brief: newest trusted, not superseded. */
export function trustedBrief(
  index: MemoryIndex,
  project: string,
): IndexedMemory | undefined {
  return index
    .list({ project, tags: ["brief"], limit: 20 })
    .items.find((note) => isTrusted(note, "brief"));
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
      .items.filter((note) => isTrusted(note, "instruction")),
  );
}
