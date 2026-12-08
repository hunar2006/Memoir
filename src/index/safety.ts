import type { SaveSafetyConfig } from "../safety/config.js";
import { HEURISTIC_LABELS } from "../safety/heuristic.js";
import { sha256Text } from "./hash.js";

export type ScanSafety = SaveSafetyConfig;

// Bump when a change to the pipeline or stored-text rules affects index decisions.
const RULES_REVISION = 5;

// D-76, D-83: held briefs and instructions carry their reason as a label.
const storedFlagLabels = new Set<string>([
  ...HEURISTIC_LABELS,
  "project-brief",
  "instruction",
]);
// Matches `forcesReview` in src/safety/pipeline.ts without importing yaml on cold reads.
const forcedReviewLabels = HEURISTIC_LABELS.filter(
  (label) => label === "chat-token-spoofing",
).sort();

export function areKnownFlags(flags: readonly string[]): boolean {
  return (
    flags.length <= storedFlagLabels.size &&
    new Set(flags).size === flags.length &&
    flags.every((flag) => storedFlagLabels.has(flag))
  );
}

export function resolveIndexSafety(safety: SaveSafetyConfig) {
  const cutoffs = {
    flagCutoff: safety?.cutoffs?.flagCutoff,
    reviewCutoff: safety?.cutoffs?.reviewCutoff,
  };
  if (
    !Number.isFinite(cutoffs.flagCutoff) ||
    !Number.isFinite(cutoffs.reviewCutoff) ||
    cutoffs.flagCutoff < 0 ||
    cutoffs.flagCutoff >= cutoffs.reviewCutoff ||
    cutoffs.reviewCutoff > 1
  ) {
    throw Object.assign(new Error("Invalid safety cutoffs."), {
      code: "INTERNAL",
    });
  }

  const weights = Object.entries(safety.profile?.labelWeights ?? {}).sort();
  const imperativeCap = safety.profile?.imperativeCap;
  const effectiveSafety: ScanSafety =
    weights.length === 0 && imperativeCap === undefined
      ? { cutoffs }
      : {
          cutoffs,
          profile: { labelWeights: Object.fromEntries(weights), imperativeCap },
        };
  return {
    safety: effectiveSafety,
    safetyRulesVersion: sha256Text(
      JSON.stringify([
        RULES_REVISION,
        [...storedFlagLabels].sort(),
        cutoffs,
        weights,
        imperativeCap,
        forcedReviewLabels,
      ]),
    ),
  };
}
