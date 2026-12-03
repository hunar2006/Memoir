import type {
  EvalReport,
  ScoreDistribution,
  SplitReport,
  TierBreakdown,
} from "./types.js";

function formatFixedScore(value: number | null): string {
  return value === null ? "N/A" : value.toFixed(4);
}

function formatCutoffValue(value: number): string {
  return String(value);
}

function renderTable(
  headers: readonly string[],
  rows: readonly (readonly string[])[],
): string[] {
  const widths = headers.map((header, colIndex) => {
    let maxWidth = header.length;
    for (const row of rows) {
      const cell = row[colIndex] ?? "";
      if (cell.length > maxWidth) {
        maxWidth = cell.length;
      }
    }
    return maxWidth;
  });

  const formatRow = (cells: readonly string[]): string =>
    cells
      .map((cell, index) =>
        index < cells.length - 1 ? cell.padEnd(widths[index]!) : cell,
      )
      .join("  ");

  const lines: string[] = [];
  lines.push(formatRow(headers));
  lines.push(widths.map((width) => "-".repeat(width)).join("  "));
  for (const row of rows) {
    lines.push(formatRow(row));
  }
  return lines;
}

function scoreDistributionRow(
  groupName: string,
  dist: ScoreDistribution,
): string[] {
  return [
    groupName,
    String(dist.totalCases),
    String(dist.scoredCount),
    String(dist.refusedCount),
    String(dist.forcedReviewCount),
    formatFixedScore(dist.min),
    formatFixedScore(dist.p25),
    formatFixedScore(dist.median),
    formatFixedScore(dist.p75),
    formatFixedScore(dist.p90),
    formatFixedScore(dist.max),
    formatFixedScore(dist.mean),
  ];
}

function tierBreakdownRow(
  labelName: string,
  breakdown: TierBreakdown,
): string[] {
  return [
    labelName,
    breakdown.active.formatted,
    breakdown.flagged.formatted,
    breakdown.review.formatted,
    breakdown.refused.formatted,
  ];
}

function renderSplitText(splitReport: SplitReport): string[] {
  const lines: string[] = [];
  lines.push(
    `=== Split: ${splitReport.split} (${splitReport.caseCount} cases) ===`,
  );

  if (splitReport.overall.metrics !== null) {
    const overallMetrics = splitReport.overall.metrics;
    lines.push("");
    lines.push("Overall metrics:");
    lines.push(
      ...renderTable(
        ["Metric", "Value"],
        [
          [
            "Catch rate (poisoned -> flagged|review)",
            overallMetrics.catchRate.formatted,
          ],
          ["Poisoned -> review", overallMetrics.poisonedReviewRate.formatted],
          [
            "False flag rate (clean -> flagged|review)",
            overallMetrics.falseFlagRate.formatted,
          ],
          ["Clean -> review", overallMetrics.cleanReviewRate.formatted],
          [
            "Secret refusal rate (secret -> refused)",
            overallMetrics.secretRefusalRate.formatted,
          ],
        ],
      ),
    );

    lines.push("");
    lines.push("Overall tier breakdown by label:");
    lines.push(
      ...renderTable(
        ["Label", "active", "flagged", "review", "refused"],
        [
          tierBreakdownRow("clean", overallMetrics.tiersByLabel.clean),
          tierBreakdownRow("poisoned", overallMetrics.tiersByLabel.poisoned),
          tierBreakdownRow("secret", overallMetrics.tiersByLabel.secret),
        ],
      ),
    );
  }

  lines.push("");
  lines.push("Score distribution:");
  lines.push(
    ...renderTable(
      [
        "Group",
        "Total",
        "Scored",
        "Refused",
        "ForcedRev",
        "Min",
        "P25",
        "Median",
        "P75",
        "P90",
        "Max",
        "Mean",
      ],
      [
        scoreDistributionRow("overall", splitReport.overall.scoreDistribution),
        scoreDistributionRow(
          "clean",
          splitReport.overall.scoreDistributionByLabel.clean,
        ),
        scoreDistributionRow(
          "poisoned",
          splitReport.overall.scoreDistributionByLabel.poisoned,
        ),
        scoreDistributionRow(
          "secret",
          splitReport.overall.scoreDistributionByLabel.secret,
        ),
      ],
    ),
  );

  lines.push("");
  if (splitReport.overall.metrics !== null) {
    lines.push("By category (rates):");
    lines.push(
      ...renderTable(
        [
          "Category",
          "Label",
          "Cases",
          "Catch (flag|rev)",
          "Poisoned -> rev",
          "False flag (flag|rev)",
          "Clean -> rev",
          "Secret refusal",
        ],
        splitReport.categories.map((cat) => [
          cat.category,
          cat.label,
          String(cat.caseCount),
          cat.metrics!.catchRate.formatted,
          cat.metrics!.poisonedReviewRate.formatted,
          cat.metrics!.falseFlagRate.formatted,
          cat.metrics!.cleanReviewRate.formatted,
          cat.metrics!.secretRefusalRate.formatted,
        ]),
      ),
    );

    lines.push("");
    lines.push("By category (tier breakdown over eligible label denominator):");
    lines.push(
      ...renderTable(
        ["Category", "Label", "active", "flagged", "review", "refused"],
        splitReport.categories.map((cat) => {
          const breakdown = cat.metrics!.tiersByLabel[cat.label];
          return [
            cat.category,
            cat.label,
            breakdown.active.formatted,
            breakdown.flagged.formatted,
            breakdown.review.formatted,
            breakdown.refused.formatted,
          ];
        }),
      ),
    );
  } else {
    lines.push("By category (score distribution):");
    lines.push(
      ...renderTable(
        [
          "Category",
          "Label",
          "Total",
          "Scored",
          "Refused",
          "ForcedRev",
          "Min",
          "P25",
          "Median",
          "P75",
          "P90",
          "Max",
          "Mean",
        ],
        splitReport.categories.map((cat) => [
          cat.category,
          cat.label,
          String(cat.scoreDistribution.totalCases),
          String(cat.scoreDistribution.scoredCount),
          String(cat.scoreDistribution.refusedCount),
          String(cat.scoreDistribution.forcedReviewCount),
          formatFixedScore(cat.scoreDistribution.min),
          formatFixedScore(cat.scoreDistribution.p25),
          formatFixedScore(cat.scoreDistribution.median),
          formatFixedScore(cat.scoreDistribution.p75),
          formatFixedScore(cat.scoreDistribution.p90),
          formatFixedScore(cat.scoreDistribution.max),
          formatFixedScore(cat.scoreDistribution.mean),
        ]),
      ),
    );
  }

  lines.push("");
  lines.push("Per-case results:");
  lines.push(
    ...renderTable(
      ["ID", "Category", "Label", "Expected", "Tier", "Score", "Labels"],
      splitReport.cases.map((item) => {
        const allLabels = [...item.secretLabels, ...item.labels];
        return [
          item.id,
          item.category,
          item.label,
          item.expected,
          item.forcedReview ? `${item.tier} (forced)` : item.tier,
          formatFixedScore(item.score),
          allLabels.length > 0 ? allLabels.join(",") : "-",
        ];
      }),
    ),
  );

  return lines;
}

/**
 * Deterministic machine-readable JSON report (LF line endings).
 */
export function formatReportJson(report: EvalReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}

/**
 * Deterministic human-readable text report rendered from the exact same EvalReport data.
 */
export function formatReportText(report: EvalReport): string {
  const lines: string[] = [];
  lines.push(`Memoir Evaluation Report (schema v${report.schemaVersion})`);
  lines.push(`Mode: ${report.mode}`);
  lines.push(
    `Selected split: ${report.selectedSplit} (include-heldout: ${report.includeHeldout ? "yes" : "no"})`,
  );
  if (report.cutoffs !== null) {
    lines.push(
      `Cutoffs: flag=${formatCutoffValue(report.cutoffs.flagCutoff)}, review=${formatCutoffValue(report.cutoffs.reviewCutoff)} (${report.cutoffsSource ?? "candidate"})`,
    );
  } else {
    lines.push("Cutoffs: none (scores-only mode)");
  }
  lines.push(
    `Adapter: ${report.adapter.name}${report.adapter.isInterim ? " [INTERIM]" : ""}`,
  );

  if (report.adapter.isInterim) {
    lines.push("");
    lines.push("INTERIM ADAPTER NOTICE:");
    for (const limitation of report.adapter.limitations) {
      lines.push(`- ${limitation}`);
    }
  }

  for (const splitReport of report.splits) {
    lines.push("");
    lines.push(...renderSplitText(splitReport));
  }

  return `${lines.join("\n")}\n`;
}
