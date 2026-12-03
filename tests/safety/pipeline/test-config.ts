import type { SaveSafetyConfig } from "../../../src/safety/config.js";

export const TEST_SAVE_SAFETY = {
  cutoffs: { flagCutoff: 0.4, reviewCutoff: 0.9 },
} as const satisfies SaveSafetyConfig;
