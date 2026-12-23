import { INDEX_ERROR_CODES, IndexError } from "./errors.js";
import type { IndexedMemory } from "./types.js";

const QUERY_TERM_SEPARATOR = /[\s\0]+/;

export interface FtsMatchExpressions {
  readonly andExpr: string;
  readonly orExpr: string | null;
}

export function splitQueryTerms(query: string): string[] {
  if (typeof query !== "string") {
    throw new IndexError(INDEX_ERROR_CODES.INVALID_QUERY);
  }
  const trimmed = query.trim();
  if (trimmed.length === 0) {
    return [];
  }
  return trimmed.split(QUERY_TERM_SEPARATOR).filter((term) => term.length > 0);
}

export function quoteFtsTerm(term: string): string {
  return `"${term.replace(/"/g, '""')}"`;
}

export function buildFtsMatchExpressions(
  query: string,
): FtsMatchExpressions | null {
  const terms = splitQueryTerms(query);
  if (terms.length === 0) {
    return null;
  }
  const quoted = terms.map(quoteFtsTerm);
  const andExpr = quoted.join(" AND ");
  const orExpr = quoted.length > 1 ? quoted.join(" OR ") : null;
  return { andExpr, orExpr };
}

// Identifier runs; unicode61 already splits on `/ . - _` and other punctuation.
const IDENTIFIER = /[A-Za-z0-9]+/g;
// The lookbehind starts one match per word; without it long unbroken text is quadratic.
const JOINED_WORD =
  /(?<![\p{L}\p{M}])[\p{L}\p{M}]+(?:[\u200C\u200D]+[\p{L}\p{M}]*)+/gu;
// camelCase humps, acronyms before a hump (OAuth -> O Auth) and digit runs.
const HUMP = /[A-Z]+(?=[A-Z][a-z])|[A-Z]?[a-z]+|[A-Z]+|[0-9]+/g;

function splitIdentifier(token: string): string[] {
  return (token.match(HUMP) ?? []).map((part) => part.toLowerCase());
}

/**
 * Sub-tokens of identifiers with camelCase humps or letter/digit boundaries
 * (`getById` -> `get by id`), and words written with a joiner (U+200C, U+200D) as they
 * are typed without it, deduplicated in order, space-joined. Pure.
 */
export function extractCodeTokens(content: string): string {
  const seen = new Set<string>();
  for (const token of content.match(IDENTIFIER) ?? []) {
    const parts = splitIdentifier(token);
    if (parts.length < 2) continue;
    for (const part of parts) seen.add(part);
  }
  for (const [word] of content.matchAll(JOINED_WORD))
    seen.add(word.replace(/[\u200C\u200D]/gu, ""));
  return [...seen].join(" ");
}

export const INLINE_OPERATOR_KEYS = [
  "file",
  "symbol",
  "decision",
  "branch",
  "tag",
  "writer",
] as const;
export type InlineOperatorKey = (typeof INLINE_OPERATOR_KEYS)[number];

export interface InlineOperator {
  readonly key: InlineOperatorKey;
  readonly value: string;
}

export interface ParsedSearchQuery {
  /** Free-text terms, split exactly like splitQueryTerms. */
  readonly terms: string[];
  readonly operators: InlineOperator[];
}

export const MAX_INLINE_OPERATORS = 16;
export const MAX_INLINE_OPERATOR_VALUE_LENGTH = 200;

// Closed lowercase allowlist; a value is bare or "quoted", never empty, and the
// token must end at whitespace. Anything else stays a literal term.
const OPERATOR_TOKEN =
  /(file|symbol|decision|branch|tag|writer):(?:"([^"\0]+)"|([^\s\0"]+))(?=[\s\0]|$)/y;
const LITERAL_TOKEN = /[^\s\0]+/y;
const SEPARATOR = /[\s\0]+/y;

/** Splits inline `key:value` operators out of a search query. */
export function parseSearchQuery(query: string): ParsedSearchQuery {
  if (typeof query !== "string") {
    throw new IndexError(INDEX_ERROR_CODES.INVALID_QUERY);
  }
  const terms: string[] = [];
  const operators: InlineOperator[] = [];
  let pos = 0;
  while (pos < query.length) {
    SEPARATOR.lastIndex = pos;
    if (SEPARATOR.exec(query) !== null) {
      pos = SEPARATOR.lastIndex;
      continue;
    }
    OPERATOR_TOKEN.lastIndex = pos;
    const op = OPERATOR_TOKEN.exec(query);
    if (op !== null) {
      const value = op[2] ?? op[3] ?? "";
      if (
        operators.length >= MAX_INLINE_OPERATORS ||
        value.length > MAX_INLINE_OPERATOR_VALUE_LENGTH
      ) {
        throw new IndexError(
          INDEX_ERROR_CODES.INVALID_QUERY,
          `Search query allows at most ${MAX_INLINE_OPERATORS} operators of at most ${MAX_INLINE_OPERATOR_VALUE_LENGTH} characters`,
        );
      }
      operators.push({ key: op[1] as InlineOperatorKey, value });
      pos = OPERATOR_TOKEN.lastIndex;
      continue;
    }
    LITERAL_TOKEN.lastIndex = pos;
    const literal = LITERAL_TOKEN.exec(query);
    // SEPARATOR did not match, so a literal always does.
    terms.push(literal![0]);
    pos = LITERAL_TOKEN.lastIndex;
  }
  return { terms, operators };
}

const TEXT_COLUMNS = "{content tags}";
const ALL_COLUMNS = "{content tags code}";

function columnPhrase(columns: string, text: string): string {
  return `${columns} : ${quoteFtsTerm(text)}`;
}

/** The term, or its camelCase split as a second phrase when it has humps. */
function codeAwarePhrase(columns: string, text: string): string {
  const exact = columnPhrase(columns, text);
  const split = (text.match(IDENTIFIER) ?? []).map(splitIdentifier);
  return split.some((parts) => parts.length > 1)
    ? `(${exact} OR ${columnPhrase(columns, split.flat().join(" "))})`
    : exact;
}

// Short words whose forms are other words: "not" is no form of "note".
const NO_FORMS = new Set(
  "the and not but for nor are was has had its you our his her him she they any all can may who why how out off per via did does this that with from".split(
    " ",
  ),
);

/** A plain English word's simple forms, without the word itself: photo gives photos. */
export function wordForms(term: string): string[] {
  const word = term.toLowerCase().replace(/^[^a-z0-9]+|[^a-z0-9]+$/gu, "");
  if (!/^[a-z]{3,}$/u.test(word) || NO_FORMS.has(word)) return [];
  const roots = new Set([word]);
  if (/ies$|ied$/u.test(word)) roots.add(`${word.slice(0, -3)}y`);
  if (/[^sui]s$/u.test(word)) roots.add(word.slice(0, -1));
  if (/(?:[sxzo]|ch|sh)es$/u.test(word)) roots.add(word.slice(0, -2));
  const base = /^(.*[aeiouy].*?)(?:ed|ing)$/u.exec(word)?.[1] ?? "";
  if (base.length > 2) {
    roots.add(base).add(`${base}e`);
    if (/([bdgklmnprt])\1$/u.test(base)) roots.add(base.slice(0, -1));
  }
  const forms = new Set<string>();
  for (const root of roots) {
    const ends = root.endsWith("e")
      ? [root, `${root}s`, `${root}d`, `${root.slice(0, -1)}ing`]
      : [root, `${root}s`, `${root}es`, `${root}ed`, `${root}ing`];
    if (/[^aeiou]y$/u.test(root))
      ends.push(`${root.slice(0, -1)}ies`, `${root.slice(0, -1)}ied`);
    if (/[^aeiou][aeiou][bdgklmnprt]$/u.test(root))
      ends.push(`${root}${root.at(-1)}ed`, `${root}${root.at(-1)}ing`);
    for (const form of ends) forms.add(form);
  }
  forms.delete(word);
  return [...forms];
}

/** The term, or for a joined word (U+200C, U+200D) also the text older notes stored. */
function anyForm(columns: string, term: string): string {
  const joined = term.replace(/[\u200C\u200D]/gu, "");
  const forms = wordForms(term);
  if (joined !== term && joined !== "") forms.push(joined);
  const exact = codeAwarePhrase(columns, term);
  return forms.length > 0
    ? `${exact} OR ${columns} : (${forms.map(quoteFtsTerm).join(" OR ")})`
    : exact;
}

export interface TieredMatchExpressions {
  /** Exact text match over content and tags. Null when there is nothing to match. */
  readonly tier1: string | null;
  /** Adds the code column and camelCase-split query terms. Null without free text. */
  readonly tier2: string | null;
  /** Adds simple word forms (photo, photos). Null without free text. */
  readonly forms: string | null;
  /** OR fallback over free text, still requiring the must-contain operators. */
  readonly tier3: string | null;
}

/**
 * FTS5 expressions for tiered search. `file:` and `decision:` must appear in
 * content or tags; `symbol:` may also match the code column, by itself or split.
 */
export function buildTieredMatchExpressions(
  terms: readonly string[],
  operators: readonly InlineOperator[],
): TieredMatchExpressions {
  const must = operators.flatMap((op) => {
    if (op.key === "file" || op.key === "decision") {
      return [columnPhrase(TEXT_COLUMNS, op.value)];
    }
    if (op.key === "symbol") return [codeAwarePhrase(ALL_COLUMNS, op.value)];
    return [];
  });
  const and = (parts: readonly string[]): string | null =>
    parts.length > 0 ? parts.map((p) => `(${p})`).join(" AND ") : null;

  if (terms.length === 0) {
    return { tier1: and(must), tier2: null, forms: null, tier3: null };
  }
  const anyTerm = terms.map((t) => anyForm(ALL_COLUMNS, t)).join(" OR ");
  return {
    tier1: and([...terms.map((t) => columnPhrase(TEXT_COLUMNS, t)), ...must]),
    tier2: and([...terms.map((t) => codeAwarePhrase(ALL_COLUMNS, t)), ...must]),
    forms: and([...terms.map((t) => anyForm(ALL_COLUMNS, t)), ...must]),
    tier3: terms.length > 1 ? and([anyTerm, ...must]) : null,
  };
}

const DAY_MS = 86_400_000;
const RECENCY_HALF_LIFE_DAYS = 90;
const BOOST_TAGS = ["brief", "pinned", "decision"];

export interface SmartRankContext {
  /** Request time in epoch ms; quantized to the day before use. */
  readonly nowMs: number;
  readonly currentBranch?: string | undefined;
}

/**
 * `s * (1 + 0.15 rec + 0.10 branch + 0.10 kind)` with `s = max(-bm25, 1e-6)`.
 * Every input is the row's own data or the request's, never corpus-wide, so
 * notes outside the search scope cannot change a score (D-58). Boosts cap at
 * 1.35x: a note with more than 1.35x the text relevance always ranks first.
 */
export function smartRankScore(
  bm25: number,
  memory: Pick<
    IndexedMemory,
    "created" | "git_branch" | "status" | "writer" | "tags"
  >,
  context: SmartRankContext,
): number {
  const s = Math.max(-bm25, 1e-6);
  const nowMs = Math.floor(context.nowMs / DAY_MS) * DAY_MS;
  const createdMs = Date.parse(memory.created);
  const rec = Number.isFinite(createdMs)
    ? Math.pow(
        2,
        -Math.max(0, Math.floor((nowMs - createdMs) / DAY_MS)) /
          RECENCY_HALF_LIFE_DAYS,
      )
    : 0;
  const branchMatch =
    context.currentBranch !== undefined &&
    memory.git_branch === context.currentBranch
      ? 1
      : 0;
  const kindBoost =
    memory.status === "active" &&
    memory.writer !== "external" &&
    BOOST_TAGS.some((tag) => memory.tags.includes(tag))
      ? 1
      : 0;
  return s * (1 + 0.15 * rec + 0.1 * branchMatch + 0.1 * kindBoost);
}
