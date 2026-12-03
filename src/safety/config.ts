export interface SafetyCutoffs {
  readonly flagCutoff: number;
  readonly reviewCutoff: number;
}

export interface MemoryProfile {
  readonly labelWeights?: Readonly<Record<string, number>>;
  readonly imperativeCap?: number;
}

export interface SaveSafetyConfig {
  readonly cutoffs: SafetyCutoffs;
  readonly profile?: MemoryProfile;
}

export const PACKAGE_SAFETY_CONFIG: SaveSafetyConfig = {
  cutoffs: { flagCutoff: 0.4, reviewCutoff: 0.7 },
};
