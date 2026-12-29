import {
  openIndex,
  type IndexedMemory,
  type MemoryIndex,
} from "../../index/index.js";
import {
  memoryDisplayPreview,
  MEMORY_NOTICE,
  escapedDisplayLine,
} from "../../tools/render-memory.js";

export const MAX_QUESTION_CODE_POINTS = 2_000;
export const MAX_PROJECTS_LISTED = 20;
export const MAX_DETECTED_PROJECTS = 5;
export const MAX_FTS_TERMS = 12;
export const MAX_FTS_TERM_LENGTH = 64;
export const MAX_FTS_QUERY_LENGTH = 300;
export const MAX_RETRIEVED_NOTES = 12;

export interface ProjectCountSummary {
  readonly project: string;
  readonly active: number;
  readonly flagged: number;
}

export interface AskRetrieval {
  readonly projects: readonly ProjectCountSummary[];
  readonly totalProjects: number;
  readonly projectsCapped: boolean;
  readonly totalActive: number;
  readonly totalFlagged: number;
  readonly detectedProjects: readonly string[];
  readonly ftsQuery: string;
  readonly memoryBlock: string;
}

const STOP_WORDS = new Set([
  "a",
  "about",
  "all",
  "an",
  "and",
  "any",
  "are",
  "as",
  "at",
  "be",
  "been",
  "by",
  "can",
  "could",
  "did",
  "do",
  "does",
  "for",
  "from",
  "get",
  "give",
  "had",
  "has",
  "have",
  "how",
  "i",
  "in",
  "into",
  "is",
  "it",
  "its",
  "list",
  "me",
  "my",
  "of",
  "on",
  "or",
  "our",
  "please",
  "show",
  "some",
  "summarize",
  "summary",
  "tell",
  "that",
  "the",
  "their",
  "there",
  "these",
  "they",
  "this",
  "those",
  "to",
  "us",
  "was",
  "we",
  "were",
  "what",
  "when",
  "where",
  "which",
  "who",
  "why",
  "will",
  "with",
  "would",
  "you",
  "your",
]);

const QUERY_TOKEN = /[\p{L}\p{N}][\p{L}\p{N}_./-]*/gu;

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

export function detectProjectsFromQuestion(
  question: string,
  projects: readonly string[],
): string[] {
  if (projects.length === 0) return [];
  const ordered = [...projects].sort(
    (a, b) => b.length - a.length || a.localeCompare(b),
  );
  const matched: string[] = [];
  for (const slug of ordered) {
    if (matched.length >= MAX_DETECTED_PROJECTS) break;
    const exact = new RegExp(
      `(?<![a-z0-9-])${escapeRegex(slug)}(?![a-z0-9-])`,
      "iu",
    );
    if (exact.test(question)) {
      matched.push(slug);
      continue;
    }
    if (slug.includes("-")) {
      const spaced = new RegExp(
        `(?<![a-z0-9-])${slug
          .split("-")
          .map(escapeRegex)
          .join("\\s+")}(?![a-z0-9-])`,
        "iu",
      );
      if (spaced.test(question)) matched.push(slug);
    }
  }
  return matched;
}

function collectBoundedTerms(
  tokens: readonly string[],
  skip: ReadonlySet<string>,
): string {
  const seen = new Set<string>();
  const kept: string[] = [];
  let length = 0;
  for (const raw of tokens) {
    const cleaned = raw.replace(/^[-./_]+|[-./_]+$/gu, "");
    if (cleaned.length === 0) continue;
    const truncated = Array.from(cleaned)
      .slice(0, MAX_FTS_TERM_LENGTH)
      .join("");
    const lower = truncated.toLowerCase();
    if (skip.has(lower) || seen.has(lower)) continue;
    const nextLength =
      length === 0 ? truncated.length : length + 1 + truncated.length;
    if (kept.length >= MAX_FTS_TERMS || nextLength > MAX_FTS_QUERY_LENGTH) {
      break;
    }
    seen.add(lower);
    kept.push(truncated);
    length = nextLength;
  }
  return kept.join(" ");
}

export function buildBoundedFtsQuery(
  question: string,
  detectedProjects: readonly string[],
): string {
  // Strip contractions before splitting so "can't" and "we’ve" don't add
  // stray terms. Keep genuine short terms such as a standalone "T".
  const rawTokens =
    question
      .replace(/\b(?:ain|can|won|shan)['’]t\b/giu, " ")
      .replace(
        /(?<=\p{L})(?:n['’]t|['’](?:s|d|m|re|ve|ll))(?![\p{L}\p{N}_])/giu,
        " ",
      )
      .match(QUERY_TOKEN) ?? [];
  if (rawTokens.length === 0) return "";

  const detectedSet = new Set<string>();
  for (const slug of detectedProjects) {
    detectedSet.add(slug.toLowerCase());
    if (slug.includes("-")) {
      for (const part of slug.split("-")) {
        if (part.length > 0) detectedSet.add(part.toLowerCase());
      }
    }
  }

  const filteredSkip = new Set<string>([...STOP_WORDS, ...detectedSet]);
  const filtered = collectBoundedTerms(rawTokens, filteredSkip);
  if (filtered.length > 0) return filtered;

  if (detectedProjects.length > 0) {
    return "";
  }
  return collectBoundedTerms(rawTokens, new Set<string>());
}

function toPreviewRecord(note: IndexedMemory) {
  return `<memory id="${note.id}">\n${escapedDisplayLine(memoryDisplayPreview(note.content))}\n</memory>`;
}

function queryIndex(index: MemoryIndex, question: string): AskRetrieval {
  const allProjects = index.listProjects();
  const detectedProjects = detectProjectsFromQuestion(question, allProjects);

  const prioritizedProjects = [
    ...detectedProjects,
    ...allProjects.filter((p) => !detectedProjects.includes(p)),
  ];
  const listedSlugs = prioritizedProjects.slice(0, MAX_PROJECTS_LISTED);

  const projects: ProjectCountSummary[] = [];
  let totalActive = 0;
  let totalFlagged = 0;
  for (const slug of listedSlugs) {
    const { active, flagged } = index.uiCounts(slug);
    totalActive += active;
    totalFlagged += flagged;
    projects.push({ project: slug, active, flagged });
  }

  const ftsQuery = buildBoundedFtsQuery(question, detectedProjects);
  let notes: IndexedMemory[] = [];

  if (detectedProjects.length > 0) {
    if (ftsQuery.length > 0) {
      notes = index.search({
        query: ftsQuery,
        projects: detectedProjects,
        limit: MAX_RETRIEVED_NOTES,
      }).results;
    }
    if (notes.length === 0) {
      notes = index.list({
        projects: detectedProjects,
        limit: MAX_RETRIEVED_NOTES,
      }).items;
    }
  } else if (ftsQuery.length > 0) {
    notes = index.search({
      query: ftsQuery,
      limit: MAX_RETRIEVED_NOTES,
    }).results;
  }

  const memoryBlock = [
    `${MEMORY_NOTICE} ${notes.length} ${notes.length === 1 ? "result" : "results"}.`,
    ...notes.map(toPreviewRecord),
  ].join("\n");

  return {
    projects,
    totalProjects: allProjects.length,
    projectsCapped: allProjects.length > MAX_PROJECTS_LISTED,
    totalActive,
    totalFlagged,
    detectedProjects,
    ftsQuery,
    memoryBlock,
  };
}

function emptyRetrieval(): AskRetrieval {
  return {
    projects: [],
    totalProjects: 0,
    projectsCapped: false,
    totalActive: 0,
    totalFlagged: 0,
    detectedProjects: [],
    ftsQuery: "",
    memoryBlock: `${MEMORY_NOTICE} 0 results.`,
  };
}

export async function retrieveAskContext(
  store: string,
  question: string,
): Promise<AskRetrieval> {
  let index: MemoryIndex;
  try {
    index = await openIndex(store, { mode: "readonly" });
  } catch {
    return emptyRetrieval();
  }
  try {
    return queryIndex(index, question);
  } catch {
    return emptyRetrieval();
  } finally {
    index.close();
  }
}
