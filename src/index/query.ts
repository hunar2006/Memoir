import { INDEX_ERROR_CODES, IndexError } from "./errors.js";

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
