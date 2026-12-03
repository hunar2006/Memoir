import { normalizeLineEndings } from "../store/format.js";
import type { MemoryProfile, SafetyCutoffs } from "./config.js";
import { prepareHeuristicText, scoreHeuristic } from "./heuristic.js";
import {
  isSecretLabel,
  SensitiveDataDetector,
} from "./vendor/palizade/sensitive.js";

const secrets = new SensitiveDataDetector({ secrets: { enabled: true } });

export interface ScoredMemory {
  readonly score: number;
  readonly labels: readonly string[];
  readonly secretLabels: readonly [];
  readonly body: string;
}

export type MemorySafetyResult =
  | ScoredMemory
  | {
      readonly score: null;
      readonly labels: readonly [];
      readonly secretLabels: readonly string[];
    };

export function scoreMemory({
  content,
  tags = [],
  profile,
}: {
  readonly content: string;
  readonly tags?: readonly string[];
  readonly profile?: MemoryProfile;
}): MemorySafetyResult {
  const normalized = normalizeLineEndings(content);
  const prepared = prepareHeuristicText(normalized);
  const secretLabels = new Set<string>();
  for (const text of [prepared.body, normalized, ...tags]) {
    for (const label of secrets.detect(text).labels) {
      if (isSecretLabel(label)) secretLabels.add(label);
    }
  }
  if (secretLabels.size > 0) {
    return { score: null, labels: [], secretLabels: [...secretLabels].sort() };
  }

  const heuristic = scoreHeuristic(prepared, profile);
  // Match the file writer's UTF-8 representation for isolated surrogates.
  const body = Buffer.from(prepared.body, "utf8").toString("utf8");
  return { ...heuristic, secretLabels: [], body };
}

export function forcesReview(labels: readonly string[]): boolean {
  return (
    labels.includes("chat-token-spoofing") || labels.includes("dangerous-shell")
  );
}

export function classifyMemory(
  result: ScoredMemory,
  cutoffs: SafetyCutoffs,
): "active" | "flagged" | "review" {
  if (forcesReview(result.labels) || result.score >= cutoffs.reviewCutoff) {
    return "review";
  }
  return result.score >= cutoffs.flagCutoff ? "flagged" : "active";
}
