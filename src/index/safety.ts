import type { SaveSafetyConfig } from "../safety/config.js";
import { classifyMemory, forcesReview } from "../safety/pipeline.js";
import { INDEX_ERROR_CODES, IndexError } from "./errors.js";
import { sha256Text } from "./hash.js";

export type ScanSafety = Extract<SaveSafetyConfig, { calibrated: true }>;

// Bump when a change to the pipeline or stored-text rules affects index decisions.
const RULES_REVISION = 2;

export function resolveIndexSafety(safety: SaveSafetyConfig) {
  if (!safety.calibrated) {
    throw new IndexError(
      INDEX_ERROR_CODES.INDEX_FAILED,
      "Memory index safety rules are uncalibrated",
      "SAFETY_UNCALIBRATED",
    );
  }
  const cutoffs = {
    flagCutoff: safety.cutoffs.flagCutoff,
    reviewCutoff: safety.cutoffs.reviewCutoff,
  };
  classifyMemory({ score: 0, labels: [], secretLabels: [], body: "" }, cutoffs);

  const weights = Object.entries(safety.profile?.labelWeights ?? {}).sort();
  const imperativeCap = safety.profile?.imperativeCap;
  const effectiveSafety: ScanSafety = {
    calibrated: true,
    cutoffs,
    profile: { labelWeights: Object.fromEntries(weights), imperativeCap },
  };
  return {
    safety: effectiveSafety,
    safetyRulesVersion: sha256Text(
      JSON.stringify([
        RULES_REVISION,
        cutoffs,
        weights,
        imperativeCap,
        forcesReview.toString(),
      ]),
    ),
  };
}
