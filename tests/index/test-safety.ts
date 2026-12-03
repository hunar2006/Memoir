import {
  openIndex as open,
  rebuildIndex as rebuild,
  startIndex as start,
  type IndexOptions,
  type OpenIndexOptions,
} from "../../src/index/index.js";
import { TEST_SAVE_SAFETY } from "../safety/pipeline/test-config.js";

export { TEST_SAVE_SAFETY };

export const TEST_CHANGED_CUTOFFS = {
  ...TEST_SAVE_SAFETY,
  cutoffs: { ...TEST_SAVE_SAFETY.cutoffs, reviewCutoff: 0.44 },
};

export function openIndex(store: string, options?: OpenIndexOptions) {
  return open(store, { safety: TEST_SAVE_SAFETY, ...options });
}

export function rebuildIndex(store: string, options?: IndexOptions) {
  return rebuild(store, { safety: TEST_SAVE_SAFETY, ...options });
}

export function startIndex(store: string, options?: IndexOptions) {
  return start(store, { safety: TEST_SAVE_SAFETY, ...options });
}
