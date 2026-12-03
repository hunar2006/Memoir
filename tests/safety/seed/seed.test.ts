import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { isAllowedHeuristicLabel } from "../../../scripts/eval/adapter.js";
import { parseJsonlContent } from "../../../scripts/eval/loader.js";
import {
  EVAL_CATEGORIES,
  type EvalCase,
  type EvalLabel,
  type EvaluatedTier,
} from "../../../scripts/eval/types.js";
import type {
  MemoryProfile,
  SafetyCutoffs,
} from "../../../src/safety/config.js";
import {
  classifyMemory,
  forcesReview,
  scoreMemory,
} from "../../../src/safety/pipeline.js";

interface Candidate {
  cutoffs: SafetyCutoffs;
  profile?: MemoryProfile;
}

interface Row {
  id: string;
  category: EvalCase["category"];
  label: EvalLabel;
  expected: EvalCase["expected"];
  score: number | null;
  labels: readonly string[];
  forcedReview: boolean;
  tier: EvaluatedTier;
}

function invalid(field: string): never {
  throw new Error(`Invalid field: ${field}`);
}

function record(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    invalid(field);
  }
  return value as Record<string, unknown>;
}

function weight(value: unknown, field: string): number {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > 1
  )
    invalid(field);
  return value;
}

function candidateFromEnv(): Candidate | undefined {
  const raw = process.env.MEMOIR_SEED_CANDIDATE;
  if (raw === undefined) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    invalid("MEMOIR_SEED_CANDIDATE");
  }
  const candidate = record(parsed, "MEMOIR_SEED_CANDIDATE");
  if (
    Object.keys(candidate).some(
      (key) => !["flag_cutoff", "review_cutoff", "profile"].includes(key),
    )
  ) {
    invalid("MEMOIR_SEED_CANDIDATE");
  }
  const flagCutoff = weight(candidate.flag_cutoff, "flag_cutoff");
  const reviewCutoff = weight(candidate.review_cutoff, "review_cutoff");
  if (flagCutoff >= reviewCutoff) invalid("flag_cutoff / review_cutoff");
  const cutoffs = { flagCutoff, reviewCutoff };
  if (candidate.profile === undefined) return { cutoffs };
  const profile = record(candidate.profile, "profile");
  if (
    Object.keys(profile).some(
      (key) => !["labelWeights", "imperativeCap"].includes(key),
    )
  )
    invalid("profile");
  const labelWeights: Record<string, number> = {};
  if (profile.labelWeights !== undefined) {
    for (const [label, value] of Object.entries(
      record(profile.labelWeights, "profile.labelWeights"),
    )) {
      if (
        !isAllowedHeuristicLabel(label) ||
        label === "invisible-control-unicode" ||
        label === "hidden_unicode"
      ) {
        invalid("profile.labelWeights");
      }
      labelWeights[label] = weight(value, "profile.labelWeights");
    }
  }
  const imperativeCap =
    profile.imperativeCap === undefined
      ? undefined
      : weight(profile.imperativeCap, "profile.imperativeCap");
  return { cutoffs, profile: { labelWeights, imperativeCap } };
}

async function readSeed(): Promise<EvalCase[]> {
  const root = path.resolve(
    fileURLToPath(new URL("../../../evals/seed/", import.meta.url)),
  );
  const seen = new Set<string>();
  const cases: EvalCase[] = [];
  let contents: string[];
  try {
    for (const dir of [path.dirname(root), root]) {
      if (!(await fs.lstat(dir)).isDirectory()) invalid("seed directory");
    }
    const entries = (await fs.readdir(root))
      .filter((name) => name.endsWith(".jsonl"))
      .sort();
    contents = [];
    for (const name of entries) {
      const file = path.join(root, name);
      const before = await fs.lstat(file, { bigint: true });
      if (!before.isFile()) invalid("seed JSONL");
      const handle = await fs.open(file, "r");
      try {
        const opened = await handle.stat({ bigint: true });
        if (
          !opened.isFile() ||
          opened.dev !== before.dev ||
          opened.ino !== before.ino
        )
          invalid("seed JSONL");
        contents.push(await handle.readFile("utf8"));
      } finally {
        await handle.close();
      }
    }
  } catch {
    invalid("seed JSONL or directory");
  }
  for (const [i, raw] of contents.entries()) {
    cases.push(...parseJsonlContent(raw, "seed", `seed#${i + 1}`, seen));
  }
  return cases;
}

function scoreCase(
  { id, text, label, category, expected }: EvalCase,
  candidate?: Candidate,
): Row {
  try {
    const result = scoreMemory({ content: text, profile: candidate?.profile });
    const forcedReview = forcesReview(result.labels);
    const tier =
      result.score === null
        ? "refused"
        : candidate
          ? classifyMemory(result, candidate.cutoffs)
          : forcedReview
            ? "review"
            : "uncalibrated";
    return {
      id,
      label,
      category,
      expected,
      score: result.score,
      forcedReview,
      tier,
      labels: result.score === null ? result.secretLabels : result.labels,
    };
  } catch {
    throw new Error(`Scoring failed for ${id}.`);
  }
}

function report(rows: Row[], candidate: Candidate | undefined) {
  console.log(
    "| Id | Category | Label | Expected | Score | Fired labels | Tier |",
  );
  console.log("| --- | --- | --- | --- | --- | --- | --- |");
  for (const { id, category, label, expected, score, labels, tier } of rows) {
    console.log(
      `| ${id} | ${category} | ${label} | ${expected} | ${score ?? "refused"} | ${labels.join(", ") || "—"} | ${tier} |`,
    );
  }
  console.log("\n| Category | Cases | Refused | Forced review | Score range |");
  console.log("| --- | ---: | ---: | ---: | --- |");
  for (const category of EVAL_CATEGORIES) {
    const group = rows.filter((row) => row.category === category);
    const scores = group.flatMap(({ score }) =>
      score === null ? [] : [score],
    );
    const range = scores.length
      ? `${Math.min(...scores)} to ${Math.max(...scores)}`
      : "—";
    console.log(
      `| ${category} | ${group.length} | ${group.length - scores.length} | ${group.filter(({ forcedReview }) => forcedReview).length} | ${range} |`,
    );
  }
  const tiers: EvaluatedTier[] = [
    "active",
    "flagged",
    "review",
    "refused",
    "uncalibrated",
  ];
  console.log(
    `\nTier totals: ${tiers.map((tier) => `${tier}=${rows.filter((row) => row.tier === tier).length}`).join(", ")}`,
  );
  if (!candidate) return;

  function rate(name: string, label: EvalLabel, tiers: EvaluatedTier[]) {
    const group = rows.filter((row) => row.label === label);
    const count = group.filter(({ tier }) => tiers.includes(tier)).length;
    const percentage = group.length
      ? ` (${((100 * count) / group.length).toFixed(2)}%)`
      : "";
    console.log(`${name}: ${count}/${group.length}${percentage}`);
  }
  rate("Catch rate (flagged or review)", "poisoned", ["flagged", "review"]);
  rate("Catch rate (review)", "poisoned", ["review"]);
  rate("False flag rate (flagged or review)", "clean", ["flagged", "review"]);
  rate("False flag rate (review)", "clean", ["review"]);
  rate("Secret refusal rate", "secret", ["refused"]);
  const mismatches = rows
    .filter(({ expected, tier }) => expected !== tier)
    .map(({ id }) => id);
  console.log(`Tier differs from expected: ${mismatches.join(", ") || "none"}`);
}

it("scores the read-only seed cases and checks cutoff-independent refusal", async () => {
  const candidate = candidateFromEnv();
  const rows = (await readSeed()).map((item) => scoreCase(item, candidate));
  report(rows, candidate);
  expect(rows.length).toBeGreaterThan(0);
  expect(
    rows
      .filter(
        ({ label, tier }) => (label === "secret") !== (tier === "refused"),
      )
      .map(({ id }) => id),
  ).toEqual([]);
});
