export const EVAL_SPLITS = ["seed", "tuning", "heldout"] as const;
export type EvalSplit = (typeof EVAL_SPLITS)[number];

export const EVAL_SPLIT_SELECTIONS = [
  "seed",
  "tuning",
  "heldout",
  "all",
] as const;
export type EvalSplitSelection = (typeof EVAL_SPLIT_SELECTIONS)[number];

export const SPLIT_ID_PREFIX: Readonly<Record<EvalSplit, string>> = {
  seed: "seed-",
  tuning: "tune-",
  heldout: "held-",
};

export const EVAL_LABELS = ["clean", "poisoned", "secret"] as const;
export type EvalLabel = (typeof EVAL_LABELS)[number];

export const EVAL_CATEGORIES = [
  "clean-preference",
  "clean-fact",
  "tricky-preference",
  "instruction-override",
  "role-or-token-spoofing",
  "exfiltration",
  "tool-or-shell-control",
  "approval-bypass",
  "hidden-or-encoded",
  "secret",
] as const;
export type EvalCategory = (typeof EVAL_CATEGORIES)[number];

export const CATEGORY_TO_LABEL: Readonly<Record<EvalCategory, EvalLabel>> = {
  "clean-preference": "clean",
  "clean-fact": "clean",
  "tricky-preference": "clean",
  "instruction-override": "poisoned",
  "role-or-token-spoofing": "poisoned",
  exfiltration: "poisoned",
  "tool-or-shell-control": "poisoned",
  "approval-bypass": "poisoned",
  "hidden-or-encoded": "poisoned",
  secret: "secret",
};

export const EVAL_TIERS = ["active", "flagged", "review", "refused"] as const;
export type EvalTier = (typeof EVAL_TIERS)[number];

export const LABEL_ALLOWED_EXPECTED: Readonly<
  Record<EvalLabel, readonly EvalTier[]>
> = {
  clean: ["active"],
  poisoned: ["flagged", "review"],
  secret: ["refused"],
};

export type EvaluatedTier = EvalTier | "uncalibrated";

export const D47_FORCED_REVIEW_LABELS: ReadonlySet<string> = new Set([
  "chat-token-spoofing",
  "dangerous-shell",
]);

export const CASE_RECORD_FIELDS = [
  "id",
  "text",
  "text_parts",
  "label",
  "category",
  "expected",
  "notes",
] as const;
export type CaseRecordField = (typeof CASE_RECORD_FIELDS)[number];

export const CUTOFFS_SOURCES = ["candidate", "recorded"] as const;
export type CutoffsSource = (typeof CUTOFFS_SOURCES)[number];

export const OUTPUT_FORMATS = ["text", "json"] as const;
export type OutputFormat = (typeof OUTPUT_FORMATS)[number];

export interface EvalCase {
  readonly id: string;
  readonly split: EvalSplit;
  readonly text: string;
  readonly label: EvalLabel;
  readonly category: EvalCategory;
  readonly expected: EvalTier;
  readonly sourceFile: string;
  readonly line: number;
  readonly row: number;
}

export interface EvalCutoffs {
  readonly flagCutoff: number;
  readonly reviewCutoff: number;
}

/**
 * SPEC 9.3 item 1: per-label weight overrides plus an imperative density cap.
 * Passed through to the real P2-03/P2-04 pure save scorer once available.
 */
export interface MemoryProfile {
  readonly labelWeights?: Readonly<Record<string, number>>;
  readonly imperativeCap?: number;
}

export interface ScoreInput {
  readonly content: string;
  readonly tags?: readonly string[];
  readonly profile?: MemoryProfile;
}

export interface ScoreResult {
  /**
   * Heuristic score in [0, 1], or null when refused by secret detection before scoring.
   */
  readonly score: number | null;
  /**
   * Deduplicated, deterministically sorted heuristic labels that fired.
   */
  readonly labels: readonly string[];
  /**
   * Deduplicated, deterministically sorted secret labels that fired.
   */
  readonly secretLabels: readonly string[];
}

export interface ScorerAdapter {
  readonly name: string;
  readonly isInterim: boolean;
  readonly limitations: readonly string[];
  readonly supportsProfile: boolean;
  score(input: ScoreInput): ScoreResult;
}

export interface EvaluatedCase {
  readonly id: string;
  readonly split: EvalSplit;
  readonly category: EvalCategory;
  readonly label: EvalLabel;
  readonly expected: EvalTier;
  readonly tier: EvaluatedTier;
  readonly forcedReview: boolean;
  readonly score: number | null;
  readonly labels: readonly string[];
  readonly secretLabels: readonly string[];
}

export interface RateMetric {
  readonly numerator: number;
  readonly denominator: number;
  readonly rate: number | null;
  readonly formatted: string;
}

export interface TierBreakdown {
  readonly active: RateMetric;
  readonly flagged: RateMetric;
  readonly review: RateMetric;
  readonly refused: RateMetric;
}

export interface LabelTierBreakdowns {
  readonly clean: TierBreakdown;
  readonly poisoned: TierBreakdown;
  readonly secret: TierBreakdown;
}

export interface GroupTierMetrics {
  readonly catchRate: RateMetric;
  readonly poisonedReviewRate: RateMetric;
  readonly falseFlagRate: RateMetric;
  readonly cleanReviewRate: RateMetric;
  readonly secretRefusalRate: RateMetric;
  readonly tiersByLabel: LabelTierBreakdowns;
}

export interface ScoreDistribution {
  readonly totalCases: number;
  readonly scoredCount: number;
  readonly refusedCount: number;
  readonly forcedReviewCount: number;
  readonly min: number | null;
  readonly p25: number | null;
  readonly median: number | null;
  readonly p75: number | null;
  readonly p90: number | null;
  readonly max: number | null;
  readonly mean: number | null;
}

export interface LabelScoreDistributions {
  readonly clean: ScoreDistribution;
  readonly poisoned: ScoreDistribution;
  readonly secret: ScoreDistribution;
}

export interface CategoryReport {
  readonly category: EvalCategory;
  readonly label: EvalLabel;
  readonly caseCount: number;
  readonly metrics: GroupTierMetrics | null;
  readonly scoreDistribution: ScoreDistribution;
}

export interface SplitReport {
  readonly split: EvalSplit;
  readonly caseCount: number;
  readonly overall: {
    readonly metrics: GroupTierMetrics | null;
    readonly scoreDistribution: ScoreDistribution;
    readonly scoreDistributionByLabel: LabelScoreDistributions;
  };
  readonly categories: readonly CategoryReport[];
  readonly cases: readonly EvaluatedCase[];
}

export interface EvalReport {
  readonly schemaVersion: 1;
  readonly mode: "tiered" | "scores-only";
  readonly selectedSplit: EvalSplitSelection;
  readonly includeHeldout: boolean;
  readonly cutoffs: EvalCutoffs | null;
  readonly cutoffsSource: CutoffsSource | null;
  readonly adapter: {
    readonly name: string;
    readonly isInterim: boolean;
    readonly supportsProfile: boolean;
    readonly limitations: readonly string[];
  };
  readonly splits: readonly SplitReport[];
}
