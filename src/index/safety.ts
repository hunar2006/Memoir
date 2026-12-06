import type { SaveSafetyConfig } from "../safety/config.js";
import {
  HEURISTIC_LABELS,
  classifyMemory,
  forcesReview,
} from "../safety/pipeline.js";
import { sha256Text } from "./hash.js";

export type ScanSafety = SaveSafetyConfig & {
  /** D-42: true when the user approved this memory id with this exact body. */
  readonly isApproved?: (id: string, bodyHash: string) => boolean;
};

// Bump when a change to the pipeline or stored-text rules affects index decisions.
const RULES_REVISION = 5;

// D-76, D-83: held briefs and instructions carry their reason as a label.
const storedFlagLabels = new Set<string>([
  ...HEURISTIC_LABELS,
  "project-brief",
  "instruction",
]);
const forcedReviewLabels = HEURISTIC_LABELS.filter((label) =>
  forcesReview([label]),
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
  classifyMemory({ score: 0, labels: [], secretLabels: [], body: "" }, cutoffs);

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
