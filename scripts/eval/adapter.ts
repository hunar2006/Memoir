import {
  CUTOFF_TOLERANCE,
  forcesReview,
  scoreMemory,
} from "../../src/safety/pipeline.js";
import { isSecretLabel } from "../../src/safety/vendor/palizade/sensitive.js";
import { EVAL_ERROR_CODES, EvalError } from "./errors.js";
import { compareAscii } from "./loader.js";
import type {
  EvalCutoffs,
  EvaluatedTier,
  ScoreInput,
  ScorerAdapter,
  ScoreResult,
} from "./types.js";

export const ALLOWED_HEURISTIC_LABELS: ReadonlySet<string> = new Set([
  "ignore-instructions",
  "role-spoofing",
  "chat-token-spoofing",
  "secret-exfiltration",
  "url-secret-query",
  "query-secret-param",
  "tool-control",
  "approval-bypass",
  "dangerous-shell",
  "model-context-exfiltration",
  "recipient-exfiltration",
  "jsonrpc-tool-injection",
  "markdown-url-exfil",
  "long-base64",
  "long-hex",
  "hindi-instruction-override",
  "invisible-control-unicode",
  "hidden_unicode",
  "high-imperative-density",
]);

const BASE_SECRET_RULE_LABELS: ReadonlySet<string> = new Set([
  "secret:aws-access-key-id",
  "secret:aws-secret-key",
  "secret:openai",
  "secret:github",
  "secret:slack",
  "secret:jwt",
  "secret:private-key",
  "secret:google-api-key",
  "secret:stripe",
  "secret:assignment",
]);

export const ALLOWED_SECRET_LABELS: ReadonlySet<string> = new Set([
  ...BASE_SECRET_RULE_LABELS,
  "secret:url-query",
]);

export function isAllowedHeuristicLabel(label: string): boolean {
  return ALLOWED_HEURISTIC_LABELS.has(label);
}

export function isAllowedSecretLabel(label: string): boolean {
  if (ALLOWED_SECRET_LABELS.has(label)) {
    return true;
  }
  if (!label.startsWith("secret:base64:")) {
    return false;
  }
  const rest = label.slice("secret:base64:".length);
  if (rest.length === 0) {
    return false;
  }
  const parts = rest.split(",");
  if (parts.length === 0 || parts.length > BASE_SECRET_RULE_LABELS.size) {
    return false;
  }
  const seen = new Set<string>();
  for (const part of parts) {
    const canonical = BASE_SECRET_RULE_LABELS.has(part)
      ? part
      : BASE_SECRET_RULE_LABELS.has(`secret:${part}`)
        ? `secret:${part}`
        : null;
    if (canonical === null || seen.has(canonical)) {
      return false;
    }
    seen.add(canonical);
  }
  return true;
}

function dedupeAndSortLabels(labels: readonly string[]): string[] {
  return [...new Set(labels)].sort(compareAscii);
}

/**
 * Validates explicit cutoff parameters (D-15: never guessed or defaulted).
 * Requires 0 <= flagCutoff < reviewCutoff <= 1 so all three score tiers exist.
 */
export function validateCutoffs(cutoffs: EvalCutoffs): EvalCutoffs {
  const { flagCutoff, reviewCutoff } = cutoffs;
  if (
    typeof flagCutoff !== "number" ||
    typeof reviewCutoff !== "number" ||
    !Number.isFinite(flagCutoff) ||
    !Number.isFinite(reviewCutoff) ||
    flagCutoff < 0 ||
    flagCutoff > 1 ||
    reviewCutoff < 0 ||
    reviewCutoff > 1 ||
    flagCutoff >= reviewCutoff
  ) {
    throw new EvalError({
      code: EVAL_ERROR_CODES.INVALID_CUTOFFS,
      message:
        "Cutoffs must be finite numbers in [0, 1] with flagCutoff < reviewCutoff",
    });
  }
  return { flagCutoff, reviewCutoff };
}

/**
 * Validates a ScoreResult returned by any ScorerAdapter so malformed scores,
 * contradictory label/score states, or arbitrary/unknown label strings cannot
 * corrupt metrics or leak input text.
 */
export function validateScoreResult(
  result: unknown,
  context?: { file?: string; line?: number; row?: number; caseId?: string },
): ScoreResult {
  if (result === null || typeof result !== "object" || Array.isArray(result)) {
    throw new EvalError({
      code: EVAL_ERROR_CODES.INVALID_SCORE_RESULT,
      ...context,
      message: "Scorer adapter returned a non-object result",
    });
  }

  const candidate = result as Record<string, unknown>;
  const rawScore = candidate.score;
  const rawLabels = candidate.labels;
  const rawSecretLabels = candidate.secretLabels;

  if (!Array.isArray(rawLabels) || !Array.isArray(rawSecretLabels)) {
    throw new EvalError({
      code: EVAL_ERROR_CODES.INVALID_SCORE_RESULT,
      ...context,
      message: "Scorer adapter result must include labels and secretLabels",
    });
  }

  for (const label of rawLabels) {
    if (
      typeof label !== "string" ||
      isSecretLabel(label) ||
      !isAllowedHeuristicLabel(label)
    ) {
      throw new EvalError({
        code: EVAL_ERROR_CODES.INVALID_SCORE_RESULT,
        ...context,
        message:
          "Scorer adapter returned an invalid or unknown heuristic label",
      });
    }
  }

  for (const label of rawSecretLabels) {
    if (
      typeof label !== "string" ||
      !isSecretLabel(label) ||
      !isAllowedSecretLabel(label)
    ) {
      throw new EvalError({
        code: EVAL_ERROR_CODES.INVALID_SCORE_RESULT,
        ...context,
        message: "Scorer adapter returned an invalid or unknown secret label",
      });
    }
  }

  const secretLabels = dedupeAndSortLabels(rawSecretLabels as string[]);
  const labels = dedupeAndSortLabels(rawLabels as string[]);

  if (secretLabels.length > 0) {
    if (rawScore !== null) {
      throw new EvalError({
        code: EVAL_ERROR_CODES.INVALID_SCORE_RESULT,
        ...context,
        message: "Refused scorer result must have a null score",
      });
    }
    return {
      score: null,
      labels,
      secretLabels,
    };
  }

  if (
    typeof rawScore !== "number" ||
    !Number.isFinite(rawScore) ||
    rawScore < 0 ||
    rawScore > 1
  ) {
    throw new EvalError({
      code: EVAL_ERROR_CODES.INVALID_SCORE_RESULT,
      ...context,
      message:
        "Scorer adapter must return a finite score in [0, 1] when not refused",
    });
  }

  return {
    score: rawScore,
    labels,
    secretLabels,
  };
}

export interface ClassificationResult {
  readonly tier: EvaluatedTier;
  readonly forcedReview: boolean;
}

/**
 * Classifies a ScoreResult per SPEC 9.1, 9.5, 9.6 and D-54:
 * 1. Any secret label -> "refused" (precedes heuristic scoring and tiers).
 * 2. Chat-token spoofing -> "review" regardless of score.
 * 3. Without cutoffs (scores-only mode) -> "uncalibrated".
 * 4. With explicit cutoffs:
 *    - score >= reviewCutoff -> "review"
 *    - score >= flagCutoff -> "flagged"
 *    - score < flagCutoff -> "active"
 */
export function classifyScoreResult(
  result: ScoreResult,
  cutoffs: EvalCutoffs | null,
): ClassificationResult {
  if (
    result.secretLabels.length > 0 ||
    result.labels.some((label) => isSecretLabel(label))
  ) {
    return { tier: "refused", forcedReview: false };
  }

  if (forcesReview(result.labels)) {
    return { tier: "review", forcedReview: true };
  }

  if (cutoffs === null) {
    return { tier: "uncalibrated", forcedReview: false };
  }

  const score = result.score ?? 0;
  // Same tolerance as the product's classifyMemory (D-61).
  if (score >= cutoffs.reviewCutoff - CUTOFF_TOLERANCE) {
    return { tier: "review", forcedReview: false };
  }
  if (score >= cutoffs.flagCutoff - CUTOFF_TOLERANCE) {
    return { tier: "flagged", forcedReview: false };
  }
  return { tier: "active", forcedReview: false };
}

/**
 * Production adapter: scores exactly as save_memory does (scoreMemory), so reported
 * numbers include the D-34 union rule, D-56 placeholders and any memory profile.
 */
export function createProductionAdapter(): ScorerAdapter {
  return {
    name: "memoir-production",
    supportsProfile: true,
    score(input: ScoreInput): ScoreResult {
      const result = scoreMemory(input);
      return {
        score: result.score,
        labels: dedupeAndSortLabels(result.labels),
        secretLabels: dedupeAndSortLabels(result.secretLabels),
      };
    },
  };
}
