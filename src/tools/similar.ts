import type { MemoryIndex } from "../index/index.js";
import {
  findContradictions,
  MAX_CHOICE_NOTES,
  type ContradictionKind,
} from "../quality/analyze.js";

// D-73: first guesses, to be tuned on real notes.
export const SIMILAR_MIN_WORDS = 8;
export const SIMILAR_CUTOFF = 0.8;
const QUERY_WORDS = 32;
const CANDIDATES = 20;
const MAX_RELATED = 5;

const words = (text: string): string[] =>
  text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/** Overlapping 3 word sequences; a note under 3 words has none. */
function shingles(list: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i + 3 <= list.length; i += 1)
    out.add(list.slice(i, i + 3).join(" "));
  return out;
}

export function similarity(a: string, b: string): number {
  const x = shingles(words(a));
  const y = shingles(words(b));
  if (x.size === 0 || y.size === 0) return 0;
  let shared = 0;
  for (const s of x) if (y.has(s)) shared += 1;
  return shared / (x.size + y.size - shared);
}

/** Fixed wording: a result never repeats words from a stored note outside its record. */
const CONFLICT_REASONS: Record<ContradictionKind, string> = {
  polarity: "one says to use something the other says not to",
  value: "they give different values for the same setting",
  choice: "they start the same way, then differ",
};
export const SAME_TARGET_REASON = "both replaced the same note";

export interface NoteConflict {
  readonly id: string;
  readonly reason: string;
}

export interface RelatedNotes {
  /** Close matches of the whole note (D-73). */
  readonly similar: readonly string[];
  /** Notes that may say the opposite (D-137). */
  readonly conflicts: readonly NoteConflict[];
}

/** Existing notes in the project that closely match or may contradict body; never throws. */
export function findRelated(
  index: MemoryIndex,
  project: string,
  body: string,
  tags: readonly string[],
): RelatedNotes {
  const list = words(body);
  if (list.length === 0) return { similar: [], conflicts: [] };
  try {
    const query = [...new Set(list)].slice(0, QUERY_WORDS).join(" ");
    const hits = index.search({ query, project, limit: CANDIDATES }).results;
    const similar =
      list.length < SIMILAR_MIN_WORDS
        ? []
        : hits.filter((hit) => similarity(body, hit.content) >= SIMILAR_CUTOFF);
    const special = (t: readonly string[]) =>
      t.includes("brief") || t.includes("handoff");
    // The new note has no id yet and is newer than every hit, so it is always idB.
    const found = special(tags)
      ? []
      : hits
          .filter((hit) => !special(hit.tags))
          .flatMap((hit) =>
            findContradictions([
              { id: "", content: body, created: "9999" },
              hit,
            ]).map((c) => ({ id: hit.id, kind: c.kind })),
          );
    const choices = found.filter((c) => c.kind === "choice").length;
    const conflicts = found
      // With the new note this is a list of notes, not rival choices.
      .filter((c) => c.kind !== "choice" || choices < MAX_CHOICE_NOTES)
      .map((c) => ({ id: c.id, reason: CONFLICT_REASONS[c.kind] }));
    return {
      similar: similar.slice(0, MAX_RELATED).map((hit) => hit.id),
      conflicts: conflicts.slice(0, MAX_RELATED),
    };
  } catch {
    // A warning is optional; a failed lookup must never fail the save.
    return { similar: [], conflicts: [] };
  }
}
