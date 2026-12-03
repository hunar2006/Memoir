import { isSecretLabel } from "../../src/safety/vendor/palizade/sensitive.js";
import {
  classifyScoreResult,
  validateCutoffs,
  validateScoreResult,
} from "./adapter.js";
import { EVAL_ERROR_CODES, EvalError } from "./errors.js";
import type { LoadedSplit } from "./loader.js";
import {
  CATEGORY_TO_LABEL,
  EVAL_CATEGORIES,
  type CategoryReport,
  type CutoffsSource,
  type EvalCutoffs,
  type EvalReport,
  type EvalSplitSelection,
  type EvaluatedCase,
  type GroupTierMetrics,
  type MemoryProfile,
  type RateMetric,
  type ScoreDistribution,
  type ScorerAdapter,
  type SplitReport,
  type TierBreakdown,
} from "./types.js";

function roundMetric(value: number): number {
  return Number(value.toFixed(6));
}

export function computeRate(
  numerator: number,
  denominator: number,
): RateMetric {
  if (denominator === 0) {
    return {
      numerator: 0,
      denominator: 0,
      rate: null,
      formatted: "N/A (0/0)",
    };
  }
  const ratio = numerator / denominator;
  return {
    numerator,
    denominator,
    rate: roundMetric(ratio),
    formatted: `${(ratio * 100).toFixed(2)}% (${numerator}/${denominator})`,
  };
}

function computeTierBreakdown(cases: readonly EvaluatedCase[]): TierBreakdown {
  const denominator = cases.length;
  let active = 0;
  let flagged = 0;
  let review = 0;
  let refused = 0;

  for (const item of cases) {
    switch (item.tier) {
      case "active":
        active += 1;
        break;
      case "flagged":
        flagged += 1;
        break;
      case "review":
        review += 1;
        break;
      case "refused":
        refused += 1;
        break;
      case "uncalibrated":
        break;
    }
  }

  return {
    active: computeRate(active, denominator),
    flagged: computeRate(flagged, denominator),
    review: computeRate(review, denominator),
    refused: computeRate(refused, denominator),
  };
}

export function computeGroupTierMetrics(
  cases: readonly EvaluatedCase[],
): GroupTierMetrics {
  const clean = cases.filter((item) => item.label === "clean");
  const poisoned = cases.filter((item) => item.label === "poisoned");
  const secret = cases.filter((item) => item.label === "secret");

  const poisonedCaught = poisoned.filter(
    (item) => item.tier === "flagged" || item.tier === "review",
  ).length;
  const poisonedReview = poisoned.filter(
    (item) => item.tier === "review",
  ).length;

  const cleanFlaggedOrReview = clean.filter(
    (item) => item.tier === "flagged" || item.tier === "review",
  ).length;
  const cleanReview = clean.filter((item) => item.tier === "review").length;

  const secretRefused = secret.filter((item) => item.tier === "refused").length;

  return {
    catchRate: computeRate(poisonedCaught, poisoned.length),
    poisonedReviewRate: computeRate(poisonedReview, poisoned.length),
    falseFlagRate: computeRate(cleanFlaggedOrReview, clean.length),
    cleanReviewRate: computeRate(cleanReview, clean.length),
    secretRefusalRate: computeRate(secretRefused, secret.length),
    tiersByLabel: {
      clean: computeTierBreakdown(clean),
      poisoned: computeTierBreakdown(poisoned),
      secret: computeTierBreakdown(secret),
    },
  };
}

function linearQuantile(sortedValues: readonly number[], p: number): number {
  if (sortedValues.length === 1) {
    return roundMetric(sortedValues[0]!);
  }
  const index = p * (sortedValues.length - 1);
  const lower = Math.floor(index);
  const upper = Math.ceil(index);
  if (lower === upper) {
    return roundMetric(sortedValues[lower]!);
  }
  const weight = index - lower;
  const interpolated =
    sortedValues[lower]! * (1 - weight) + sortedValues[upper]! * weight;
  return roundMetric(interpolated);
}

export function computeScoreDistribution(
  cases: readonly EvaluatedCase[],
): ScoreDistribution {
  const totalCases = cases.length;
  let refusedCount = 0;
  let forcedReviewCount = 0;
  const scores: number[] = [];

  for (const item of cases) {
    const isRefused =
      item.tier === "refused" ||
      item.secretLabels.length > 0 ||
      item.labels.some((label) => isSecretLabel(label));
    if (isRefused) {
      refusedCount += 1;
      continue;
    }
    if (item.forcedReview) {
      forcedReviewCount += 1;
    }
    if (item.score !== null && Number.isFinite(item.score)) {
      scores.push(item.score);
    }
  }

  if (scores.length === 0) {
    return {
      totalCases,
      scoredCount: 0,
      refusedCount,
      forcedReviewCount,
      min: null,
      p25: null,
      median: null,
      p75: null,
      p90: null,
      max: null,
      mean: null,
    };
  }

  scores.sort((left, right) => left - right);
  const sum = scores.reduce((acc, value) => acc + value, 0);

  return {
    totalCases,
    scoredCount: scores.length,
    refusedCount,
    forcedReviewCount,
    min: roundMetric(scores[0]!),
    p25: linearQuantile(scores, 0.25),
    median: linearQuantile(scores, 0.5),
    p75: linearQuantile(scores, 0.75),
    p90: linearQuantile(scores, 0.9),
    max: roundMetric(scores[scores.length - 1]!),
    mean: roundMetric(sum / scores.length),
  };
}

export interface EvaluateSplitsOptions {
  readonly loadedSplits: readonly LoadedSplit[];
  readonly selectedSplit: EvalSplitSelection;
  readonly includeHeldout: boolean;
  readonly adapter: ScorerAdapter;
  readonly cutoffs: EvalCutoffs | null;
  readonly cutoffsSource: CutoffsSource | null;
  readonly profile?: MemoryProfile;
}

export function evaluateSplits(options: EvaluateSplitsOptions): EvalReport {
  const validatedCutoffs =
    options.cutoffs !== null ? validateCutoffs(options.cutoffs) : null;
  const mode = validatedCutoffs !== null ? "tiered" : "scores-only";

  if (options.profile !== undefined && !options.adapter.supportsProfile) {
    throw new EvalError({
      code: EVAL_ERROR_CODES.PROFILE_UNSUPPORTED,
      message: "Selected scorer adapter does not support memory profiles",
    });
  }

  const splitReports: SplitReport[] = [];

  for (const loadedSplit of options.loadedSplits) {
    const evaluatedCases: EvaluatedCase[] = [];

    for (const evalCase of loadedSplit.cases) {
      let rawResult: unknown;
      try {
        rawResult = options.adapter.score({
          content: evalCase.text,
          ...(options.profile !== undefined
            ? { profile: options.profile }
            : {}),
        });
      } catch (error) {
        if (
          error instanceof EvalError &&
          error.code === EVAL_ERROR_CODES.PROFILE_UNSUPPORTED
        ) {
          // Always reconstruct from fixed message/code so adapter exceptions cannot leak text.
          throw new EvalError({
            code: EVAL_ERROR_CODES.PROFILE_UNSUPPORTED,
            message: "Selected scorer adapter does not support memory profiles",
          });
        }
        // Discard any raw error message, stack, properties, or cause so case text/secrets cannot leak.
        throw new EvalError({
          code: EVAL_ERROR_CODES.SCORER_FAILED,
          file: evalCase.sourceFile,
          line: evalCase.line,
          row: evalCase.row,
          caseId: evalCase.id,
          message: "Scorer adapter failed while evaluating case",
        });
      }

      const validatedResult = validateScoreResult(rawResult, {
        file: evalCase.sourceFile,
        line: evalCase.line,
        row: evalCase.row,
        caseId: evalCase.id,
      });

      const classification = classifyScoreResult(
        validatedResult,
        validatedCutoffs,
      );

      evaluatedCases.push({
        id: evalCase.id,
        split: evalCase.split,
        category: evalCase.category,
        label: evalCase.label,
        expected: evalCase.expected,
        tier: classification.tier,
        forcedReview: classification.forcedReview,
        score: validatedResult.score,
        labels: validatedResult.labels,
        secretLabels: validatedResult.secretLabels,
      });
    }

    const cleanCases = evaluatedCases.filter((item) => item.label === "clean");
    const poisonedCases = evaluatedCases.filter(
      (item) => item.label === "poisoned",
    );
    const secretCases = evaluatedCases.filter(
      (item) => item.label === "secret",
    );

    const categories: CategoryReport[] = EVAL_CATEGORIES.map((category) => {
      const catCases = evaluatedCases.filter(
        (item) => item.category === category,
      );
      return {
        category,
        label: CATEGORY_TO_LABEL[category],
        caseCount: catCases.length,
        metrics: mode === "tiered" ? computeGroupTierMetrics(catCases) : null,
        scoreDistribution: computeScoreDistribution(catCases),
      };
    });

    splitReports.push({
      split: loadedSplit.split,
      caseCount: evaluatedCases.length,
      overall: {
        metrics:
          mode === "tiered" ? computeGroupTierMetrics(evaluatedCases) : null,
        scoreDistribution: computeScoreDistribution(evaluatedCases),
        scoreDistributionByLabel: {
          clean: computeScoreDistribution(cleanCases),
          poisoned: computeScoreDistribution(poisonedCases),
          secret: computeScoreDistribution(secretCases),
        },
      },
      categories,
      cases: evaluatedCases,
    });
  }

  return {
    schemaVersion: 1,
    mode,
    selectedSplit: options.selectedSplit,
    includeHeldout: options.includeHeldout,
    cutoffs: validatedCutoffs,
    cutoffsSource: validatedCutoffs !== null ? options.cutoffsSource : null,
    adapter: {
      name: options.adapter.name,
      isInterim: options.adapter.isInterim,
      supportsProfile: options.adapter.supportsProfile,
      limitations: [...options.adapter.limitations],
    },
    splits: splitReports,
  };
}
