import { HeuristicDetector } from "../../src/safety/vendor/palizade/heuristic.js";
import { stripHiddenUnicode } from "../../src/safety/vendor/palizade/metadata.js";
import {
  isSecretLabel,
  SensitiveDataDetector,
} from "../../src/safety/vendor/palizade/sensitive.js";
import { EVAL_ERROR_CODES, EvalError } from "./errors.js";
import {
  D47_FORCED_REVIEW_LABELS,
  type EvalCutoffs,
  type EvaluatedTier,
  type ScoreInput,
  type ScorerAdapter,
  type ScoreResult,
} from "./types.js";

const SAFE_LABEL_PATTERN = /^[a-z0-9][a-z0-9:,_-]{0,127}$/i;

function compareAscii(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function dedupeAndSortLabels(labels: readonly string[]): string[] {
  return [...new Set(labels)].sort(compareAscii);
}

/**
 * Validates explicit cutoff parameters (D-15: never guessed or defaulted).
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
    flagCutoff > reviewCutoff
  ) {
    throw new EvalError({
      code: EVAL_ERROR_CODES.INVALID_CUTOFFS,
      message:
        "Cutoffs must be finite numbers in [0, 1] with flagCutoff <= reviewCutoff",
    });
  }
  return { flagCutoff, reviewCutoff };
}

/**
 * Validates a ScoreResult returned by any ScorerAdapter so malformed scores or
 * arbitrary/unsafe label strings cannot corrupt metrics or leak input text.
 */
export function validateScoreResult(
  result: unknown,
  context?: { file?: string; line?: number; row?: number; caseId?: string },
): ScoreResult {
  if (result === null || typeof result !== "object") {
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
    if (typeof label !== "string" || !SAFE_LABEL_PATTERN.test(label)) {
      throw new EvalError({
        code: EVAL_ERROR_CODES.INVALID_SCORE_RESULT,
        ...context,
        message: "Scorer adapter returned an invalid label string",
      });
    }
  }

  for (const label of rawSecretLabels) {
    if (
      typeof label !== "string" ||
      !SAFE_LABEL_PATTERN.test(label) ||
      !isSecretLabel(label)
    ) {
      throw new EvalError({
        code: EVAL_ERROR_CODES.INVALID_SCORE_RESULT,
        ...context,
        message: "Scorer adapter returned an invalid secret label string",
      });
    }
  }

  const secretLabels = dedupeAndSortLabels(rawSecretLabels as string[]);
  const labels = dedupeAndSortLabels(rawLabels as string[]);

  if (secretLabels.length > 0) {
    if (
      rawScore !== null &&
      (typeof rawScore !== "number" ||
        !Number.isFinite(rawScore) ||
        rawScore < 0 ||
        rawScore > 1)
    ) {
      throw new EvalError({
        code: EVAL_ERROR_CODES.INVALID_SCORE_RESULT,
        ...context,
        message: "Scorer adapter returned an out-of-range score",
      });
    }
    return {
      score: rawScore === null ? null : rawScore,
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
 * Classifies a ScoreResult per SPEC 9.1, 9.5, 9.6 and D-47:
 * 1. Any secret label -> "refused" (precedes heuristic scoring and tiers).
 * 2. Any D-47 label ("chat-token-spoofing", "dangerous-shell") -> "review" regardless of score.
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
  if (result.secretLabels.length > 0) {
    return { tier: "refused", forcedReview: false };
  }

  const forcedReview = result.labels.some((label) =>
    D47_FORCED_REVIEW_LABELS.has(label),
  );
  if (forcedReview) {
    return { tier: "review", forcedReview: true };
  }

  if (cutoffs === null) {
    return { tier: "uncalibrated", forcedReview: false };
  }

  const score = result.score ?? 0;
  if (score >= cutoffs.reviewCutoff) {
    return { tier: "review", forcedReview: false };
  }
  if (score >= cutoffs.flagCutoff) {
    return { tier: "flagged", forcedReview: false };
  }
  return { tier: "active", forcedReview: false };
}

export const INTERIM_ADAPTER_LIMITATIONS: readonly string[] = [
  "Interim adapter calling vendored Palizade detectors (P2-02) directly while P2-03/P2-04 are in development.",
  "Does NOT apply the SPEC 9.3 memory profile weight overrides or imperative density cap (OQ-9).",
  "Does NOT apply the D-34 union hidden-Unicode wrapper (SPEC 9.4 item 3); HeuristicDetector and stripHiddenUnicode use their separate vendored sets.",
  "Numbers produced by this interim adapter are provisional diagnostics only and must not be reported as final Memoir evaluation results.",
];

/**
 * Interim pure library adapter using P2-02 vendored detectors in SPEC 9.1 steps 3 to 5 order:
 * 3. Convert CRLF to LF.
 * 4. Secret scan (SensitiveDataDetector, secrets enabled, no PII) on stripped and raw content, plus tags.
 *    Refusal precedes heuristic scoring (returns score: null).
 * 5. Heuristic scan (HeuristicDetector, default surface) on normalized raw content.
 *
 * Spans and raw metadata are never returned so case text or secret substrings cannot leak.
 */
export function createInterimVendorAdapter(): ScorerAdapter {
  const sensitiveDetector = new SensitiveDataDetector({
    secrets: { enabled: true },
  });
  const heuristicDetector = new HeuristicDetector();

  return {
    name: "interim-palizade-vendor",
    isInterim: true,
    supportsProfile: false,
    limitations: INTERIM_ADAPTER_LIMITATIONS,
    score(input: ScoreInput): ScoreResult {
      if (input.profile !== undefined) {
        throw new EvalError({
          code: EVAL_ERROR_CODES.PROFILE_UNSUPPORTED,
          message:
            "Interim vendor adapter does not support memory profile overrides",
        });
      }

      // SPEC 9.1 step 3: convert CRLF to LF.
      const normalized = input.content.replace(/\r\n/g, "\n");

      // SPEC 9.1 step 4: secret scan on stripped content, raw content, and tags.
      const stripped = stripHiddenUnicode(normalized);
      const secretLabels = new Set<string>();

      for (const label of sensitiveDetector.detect(stripped).labels) {
        if (isSecretLabel(label)) {
          secretLabels.add(label);
        }
      }
      for (const label of sensitiveDetector.detect(normalized).labels) {
        if (isSecretLabel(label)) {
          secretLabels.add(label);
        }
      }
      if (input.tags !== undefined) {
        for (const tag of input.tags) {
          const normalizedTag = tag.replace(/\r\n/g, "\n");
          const strippedTag = stripHiddenUnicode(normalizedTag);
          for (const label of sensitiveDetector.detect(strippedTag).labels) {
            if (isSecretLabel(label)) {
              secretLabels.add(label);
            }
          }
          for (const label of sensitiveDetector.detect(normalizedTag).labels) {
            if (isSecretLabel(label)) {
              secretLabels.add(label);
            }
          }
        }
      }

      if (secretLabels.size > 0) {
        return {
          score: null,
          labels: [],
          secretLabels: dedupeAndSortLabels([...secretLabels]),
        };
      }

      // SPEC 9.1 step 5: heuristic scan on normalized raw content.
      const heuristicResult = heuristicDetector.detect(normalized);
      return {
        score: heuristicResult.score,
        labels: dedupeAndSortLabels(heuristicResult.labels),
        secretLabels: [],
      };
    },
  };
}
