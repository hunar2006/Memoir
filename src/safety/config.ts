export interface SafetyCutoffs {
  readonly flagCutoff: number;
  readonly reviewCutoff: number;
}

export interface MemoryProfile {
  readonly labelWeights?: Readonly<Record<string, number>>;
  readonly imperativeCap?: number;
}

export type SaveSafetyConfig =
  | { readonly calibrated: false }
  | {
      readonly calibrated: true;
      readonly cutoffs: SafetyCutoffs;
      readonly profile?: MemoryProfile;
    };

export const PACKAGE_SAFETY_CONFIG: SaveSafetyConfig = { calibrated: false };
