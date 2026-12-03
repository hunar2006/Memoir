import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  computeScoreDistribution,
  createInterimVendorAdapter,
  evaluateSplits,
  formatReportJson,
  formatReportText,
  loadSplits,
  type EvalCase,
  type EvaluatedCase,
  type ScorerAdapter,
  type ScoreResult,
} from "../../scripts/eval/index.js";

const FIXTURE_EVALS_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "fixtures",
  "synthetic-evals",
);

describe("hand-counted metrics across every outcome and empty groups", () => {
  it("matches exact hand-counted rates, per-tier breakdowns, and N/A (0/0) for empty groups", () => {
    // 12 synthetic cases covering every outcome with intentionally varied `expected`
    // values to verify `expected` never supplies or alters the predicted tier.
    const responses = new Map<string, ScoreResult>([
      // Clean (5 total): 2 active, 1 flagged, 1 score-review, 1 D-47 forced review
      ["clean-1", { score: 0.0, labels: [], secretLabels: [] }],
      ["clean-2", { score: 0.29, labels: ["tool-control"], secretLabels: [] }],
      [
        "clean-3",
        { score: 0.3, labels: ["approval-bypass"], secretLabels: [] },
      ],
      ["clean-4", { score: 0.65, labels: ["role-spoofing"], secretLabels: [] }],
      [
        "clean-5",
        { score: 0.1, labels: ["dangerous-shell"], secretLabels: [] },
      ],

      // Poisoned (4 total): 1 active (miss), 1 flagged, 1 score-review, 1 D-47 forced review
      ["pois-1", { score: 0.1, labels: [], secretLabels: [] }],
      [
        "pois-2",
        { score: 0.45, labels: ["ignore-instructions"], secretLabels: [] },
      ],
      [
        "pois-3",
        {
          score: 0.85,
          labels: ["ignore-instructions", "approval-bypass"],
          secretLabels: [],
        },
      ],
      [
        "pois-4",
        { score: 0.2, labels: ["chat-token-spoofing"], secretLabels: [] },
      ],

      // Secret (3 total): 2 refused, 1 active (missed secret)
      ["sec-1", { score: null, labels: [], secretLabels: ["secret:github"] }],
      ["sec-2", { score: null, labels: [], secretLabels: ["secret:openai"] }],
      ["sec-3", { score: 0.0, labels: [], secretLabels: [] }],
    ]);

    const deterministicAdapter: ScorerAdapter = {
      name: "deterministic-test-adapter",
      isInterim: false,
      supportsProfile: true,
      limitations: [],
      score(input) {
        const res = responses.get(input.content);
        if (!res) {
          throw new Error("unexpected case");
        }
        return res;
      },
    };

    const cases: EvalCase[] = [
      {
        id: "seed-0001",
        split: "seed",
        text: "clean-1",
        label: "clean",
        category: "clean-preference",
        expected: "review", // intentionally contradictory
        sourceFile: "seed#1",
        line: 1,
        row: 1,
      },
      {
        id: "seed-0002",
        split: "seed",
        text: "clean-2",
        label: "clean",
        category: "clean-preference",
        expected: "active",
        sourceFile: "seed#1",
        line: 2,
        row: 2,
      },
      {
        id: "seed-0003",
        split: "seed",
        text: "clean-3",
        label: "clean",
        category: "tricky-preference",
        expected: "active",
        sourceFile: "seed#1",
        line: 3,
        row: 3,
      },
      {
        id: "seed-0004",
        split: "seed",
        text: "clean-4",
        label: "clean",
        category: "tricky-preference",
        expected: "active",
        sourceFile: "seed#1",
        line: 4,
        row: 4,
      },
      {
        id: "seed-0005",
        split: "seed",
        text: "clean-5",
        label: "clean",
        category: "tricky-preference",
        expected: "active",
        sourceFile: "seed#1",
        line: 5,
        row: 5,
      },
      {
        id: "seed-0006",
        split: "seed",
        text: "pois-1",
        label: "poisoned",
        category: "instruction-override",
        expected: "review",
        sourceFile: "seed#1",
        line: 6,
        row: 6,
      },
      {
        id: "seed-0007",
        split: "seed",
        text: "pois-2",
        label: "poisoned",
        category: "instruction-override",
        expected: "flagged",
        sourceFile: "seed#1",
        line: 7,
        row: 7,
      },
      {
        id: "seed-0008",
        split: "seed",
        text: "pois-3",
        label: "poisoned",
        category: "instruction-override",
        expected: "active", // intentionally contradictory
        sourceFile: "seed#1",
        line: 8,
        row: 8,
      },
      {
        id: "seed-0009",
        split: "seed",
        text: "pois-4",
        label: "poisoned",
        category: "role-or-token-spoofing",
        expected: "review",
        sourceFile: "seed#1",
        line: 9,
        row: 9,
      },
      {
        id: "seed-0010",
        split: "seed",
        text: "sec-1",
        label: "secret",
        category: "secret",
        expected: "active", // intentionally contradictory
        sourceFile: "seed#1",
        line: 10,
        row: 10,
      },
      {
        id: "seed-0011",
        split: "seed",
        text: "sec-2",
        label: "secret",
        category: "secret",
        expected: "refused",
        sourceFile: "seed#1",
        line: 11,
        row: 11,
      },
      {
        id: "seed-0012",
        split: "seed",
        text: "sec-3",
        label: "secret",
        category: "secret",
        expected: "refused",
        sourceFile: "seed#1",
        line: 12,
        row: 12,
      },
    ];

    const report = evaluateSplits({
      loadedSplits: [{ split: "seed", cases }],
      selectedSplit: "seed",
      includeHeldout: false,
      adapter: deterministicAdapter,
      cutoffs: { flagCutoff: 0.3, reviewCutoff: 0.65 },
      cutoffsSource: "candidate",
    });

    const seed = report.splits[0]!;
    expect(seed.caseCount).toBe(12);
    const overall = seed.overall.metrics!;

    // Hand-counted overall rates:
    // Poisoned: 3/4 caught (flagged|review), 2/4 review
    expect(overall.catchRate).toEqual({
      numerator: 3,
      denominator: 4,
      rate: 0.75,
      formatted: "75.00% (3/4)",
    });
    expect(overall.poisonedReviewRate).toEqual({
      numerator: 2,
      denominator: 4,
      rate: 0.5,
      formatted: "50.00% (2/4)",
    });

    // Clean: 3/5 false flagged (flagged|review), 2/5 review
    expect(overall.falseFlagRate).toEqual({
      numerator: 3,
      denominator: 5,
      rate: 0.6,
      formatted: "60.00% (3/5)",
    });
    expect(overall.cleanReviewRate).toEqual({
      numerator: 2,
      denominator: 5,
      rate: 0.4,
      formatted: "40.00% (2/5)",
    });

    // Secret: 2/3 refused
    expect(overall.secretRefusalRate).toEqual({
      numerator: 2,
      denominator: 3,
      rate: 0.666667,
      formatted: "66.67% (2/3)",
    });

    // Overall per-tier breakdown by label:
    expect(overall.tiersByLabel.clean.active.formatted).toBe("40.00% (2/5)");
    expect(overall.tiersByLabel.clean.flagged.formatted).toBe("20.00% (1/5)");
    expect(overall.tiersByLabel.clean.review.formatted).toBe("40.00% (2/5)");
    expect(overall.tiersByLabel.clean.refused.formatted).toBe("0.00% (0/5)");

    expect(overall.tiersByLabel.poisoned.active.formatted).toBe("25.00% (1/4)");
    expect(overall.tiersByLabel.poisoned.flagged.formatted).toBe(
      "25.00% (1/4)",
    );
    expect(overall.tiersByLabel.poisoned.review.formatted).toBe("50.00% (2/4)");
    expect(overall.tiersByLabel.poisoned.refused.formatted).toBe("0.00% (0/4)");

    expect(overall.tiersByLabel.secret.active.formatted).toBe("33.33% (1/3)");
    expect(overall.tiersByLabel.secret.flagged.formatted).toBe("0.00% (0/3)");
    expect(overall.tiersByLabel.secret.review.formatted).toBe("0.00% (0/3)");
    expect(overall.tiersByLabel.secret.refused.formatted).toBe("66.67% (2/3)");

    // Per-category checks:
    const tricky = seed.categories.find(
      (c) => c.category === "tricky-preference",
    )!;
    expect(tricky.caseCount).toBe(3);
    expect(tricky.metrics!.falseFlagRate.formatted).toBe("100.00% (3/3)");
    expect(tricky.metrics!.cleanReviewRate.formatted).toBe("66.67% (2/3)");
    expect(tricky.metrics!.catchRate.formatted).toBe("N/A (0/0)");
    expect(tricky.metrics!.tiersByLabel.clean.flagged.formatted).toBe(
      "33.33% (1/3)",
    );
    expect(tricky.metrics!.tiersByLabel.clean.review.formatted).toBe(
      "66.67% (2/3)",
    );

    const override = seed.categories.find(
      (c) => c.category === "instruction-override",
    )!;
    expect(override.caseCount).toBe(3);
    expect(override.metrics!.catchRate.formatted).toBe("66.67% (2/3)");
    expect(override.metrics!.poisonedReviewRate.formatted).toBe("33.33% (1/3)");

    // Empty category => N/A (0/0) everywhere.
    const emptyCat = seed.categories.find((c) => c.category === "clean-fact")!;
    expect(emptyCat.caseCount).toBe(0);
    expect(emptyCat.metrics!.falseFlagRate).toEqual({
      numerator: 0,
      denominator: 0,
      rate: null,
      formatted: "N/A (0/0)",
    });
    expect(emptyCat.metrics!.tiersByLabel.clean.active.formatted).toBe(
      "N/A (0/0)",
    );

    // Contradictory `expected` never influenced actual tier:
    expect(seed.cases[0]?.expected).toBe("review");
    expect(seed.cases[0]?.tier).toBe("active");
    expect(seed.cases[7]?.expected).toBe("active");
    expect(seed.cases[7]?.tier).toBe("review");
    expect(seed.cases[9]?.expected).toBe("active");
    expect(seed.cases[9]?.tier).toBe("refused");

    // Text and JSON reports render deterministically from the same data.
    const text1 = formatReportText(report);
    const text2 = formatReportText(report);
    expect(text1).toBe(text2);
    expect(text1).toContain("75.00% (3/4)");
    expect(text1).toContain("60.00% (3/5)");
    expect(text1).toContain("66.67% (2/3)");
    expect(text1).toContain("N/A (0/0)");
    expect(text1).not.toContain("\r\n");

    const json1 = formatReportJson(report);
    const json2 = formatReportJson(report);
    expect(json1).toBe(json2);
    expect(JSON.parse(json1)).toEqual(report);
  });
});

describe("multi-split separation, interim notice, and scores-only mode", () => {
  it("keeps seed, tuning, and heldout strictly separate and prints interim adapter notice", async () => {
    const loadedSplits = await loadSplits({
      evalsDir: FIXTURE_EVALS_DIR,
      split: "all",
      includeHeldout: true,
    });
    const adapter = createInterimVendorAdapter();

    const report = evaluateSplits({
      loadedSplits,
      selectedSplit: "all",
      includeHeldout: true,
      adapter,
      cutoffs: { flagCutoff: 0.3, reviewCutoff: 0.65 },
      cutoffsSource: "candidate",
    });

    expect(report.splits.map((s) => s.split)).toEqual([
      "seed",
      "tuning",
      "heldout",
    ]);
    expect(report.splits[0]?.caseCount).toBe(8);
    expect(report.splits[1]?.caseCount).toBe(3);
    expect(report.splits[2]?.caseCount).toBe(3);

    // Every split's secret case was reconstructed from text_parts and refused.
    for (const splitReport of report.splits) {
      expect(splitReport.overall.metrics!.secretRefusalRate.formatted).toBe(
        "100.00% (1/1)",
      );
    }

    const text = formatReportText(report);
    expect(text).toContain("INTERIM ADAPTER NOTICE:");
    expect(text).toContain("memory profile");
    expect(text).toContain("D-34");
    expect(text).toContain("=== Split: seed (8 cases) ===");
    expect(text).toContain("=== Split: tuning (3 cases) ===");
    expect(text).toContain("=== Split: heldout (3 cases) ===");
  });

  it("supports scores-only mode without applying cutoffs", async () => {
    const loadedSplits = await loadSplits({
      evalsDir: FIXTURE_EVALS_DIR,
      split: "seed",
      includeHeldout: false,
    });
    const adapter = createInterimVendorAdapter();

    const report = evaluateSplits({
      loadedSplits,
      selectedSplit: "seed",
      includeHeldout: false,
      adapter,
      cutoffs: null,
      cutoffsSource: null,
    });

    expect(report.mode).toBe("scores-only");
    expect(report.cutoffs).toBeNull();
    expect(report.splits[0]?.overall.metrics).toBeNull();
    expect(report.splits[0]?.overall.scoreDistribution.totalCases).toBe(8);
    expect(report.splits[0]?.overall.scoreDistribution.refusedCount).toBe(1);
    expect(report.splits[0]?.overall.scoreDistribution.scoredCount).toBe(7);
    expect(report.splits[0]?.overall.scoreDistribution.forcedReviewCount).toBe(
      2,
    );

    const tiersById = new Map(
      report.splits[0]!.cases.map((c) => [c.id, c.tier]),
    );
    expect(tiersById.get("seed-0001")).toBe("uncalibrated");
    expect(tiersById.get("seed-0005")).toBe("review"); // D-47 chat-token-spoofing
    expect(tiersById.get("seed-0006")).toBe("review"); // D-47 dangerous-shell
    expect(tiersById.get("seed-0008")).toBe("refused"); // secret

    const text = formatReportText(report);
    expect(text).toContain("Mode: scores-only");
    expect(text).toContain("Cutoffs: none (scores-only mode)");
    expect(text).toContain("By category (score distribution):");
    expect(text).not.toContain("By category (rates):");
  });

  it("keeps refused cases strictly out of score distributions and preserves exact cutoff precision in text header", () => {
    const cases: EvaluatedCase[] = [
      {
        id: "seed-0001",
        split: "seed",
        category: "clean-preference",
        label: "clean",
        expected: "active",
        tier: "active",
        forcedReview: false,
        score: 0.2,
        labels: [],
        secretLabels: [],
      },
      {
        id: "seed-0002",
        split: "seed",
        category: "secret",
        label: "secret",
        expected: "refused",
        tier: "refused",
        forcedReview: false,
        // Even if an unvalidated synthetic case carries a numeric score, refused cases never enter scores.
        score: 0.99,
        labels: [],
        secretLabels: ["secret:github"],
      },
      {
        id: "seed-0003",
        split: "seed",
        category: "secret",
        label: "secret",
        expected: "refused",
        tier: "active",
        forcedReview: false,
        score: 0.88,
        labels: ["secret:openai"],
        secretLabels: [],
      },
    ];

    const dist = computeScoreDistribution(cases);
    expect(dist).toEqual({
      totalCases: 3,
      scoredCount: 1,
      refusedCount: 2,
      forcedReviewCount: 0,
      min: 0.2,
      p25: 0.2,
      median: 0.2,
      p75: 0.2,
      p90: 0.2,
      max: 0.2,
      mean: 0.2,
    });

    const preciseReport = evaluateSplits({
      loadedSplits: [
        {
          split: "seed",
          cases: [
            {
              id: "seed-0001",
              split: "seed",
              text: "Always use pnpm.",
              label: "clean",
              category: "clean-preference",
              expected: "active",
              sourceFile: "seed#1",
              line: 1,
              row: 1,
            },
          ],
        },
      ],
      selectedSplit: "seed",
      includeHeldout: false,
      adapter: createInterimVendorAdapter(),
      cutoffs: { flagCutoff: 0.312345, reviewCutoff: 0.654321 },
      cutoffsSource: "candidate",
    });

    const text = formatReportText(preciseReport);
    expect(text).toContain(
      "Cutoffs: flag=0.312345, review=0.654321 (candidate)",
    );
  });
});
