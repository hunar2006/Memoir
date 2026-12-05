import type { MemoryIndex } from "../index/index.js";

// D-73: first guesses, to be tuned on real notes.
export const SIMILAR_MIN_WORDS = 8;
export const SIMILAR_CUTOFF = 0.8;
const QUERY_WORDS = 32;
const CANDIDATES = 5;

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

/** Ids of existing notes in the project that closely match body; never throws. */
export function findSimilar(
  index: MemoryIndex,
  project: string,
  body: string,
): string[] {
  const list = words(body);
  if (list.length < SIMILAR_MIN_WORDS) return [];
  try {
    const query = [...new Set(list)].slice(0, QUERY_WORDS).join(" ");
    return index
      .search({ query, project, limit: CANDIDATES })
      .results.filter((hit) => similarity(body, hit.content) >= SIMILAR_CUTOFF)
      .map((hit) => hit.id);
  } catch {
    // A warning is optional; a failed lookup must never fail the save.
    return [];
  }
}
