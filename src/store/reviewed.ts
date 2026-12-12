import { createHash } from "node:crypto";
import type { MemoryFile } from "./types.js";

/** Bind the user's UI dismissal to the exact record, including its warnings. */
export function reviewDigest(note: MemoryFile): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        note.id,
        note.project,
        note.writer,
        note.created,
        note.tags,
        note.body,
        note.flags ?? [],
        note.git_branch,
        note.git_commit,
        note.supersedes,
        note.confirmed_by,
        note.confirmed_at,
      ]),
    )
    .digest("hex");
}
