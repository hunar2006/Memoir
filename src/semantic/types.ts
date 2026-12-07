/** Turns texts into fixed-length vectors. Memoir ships none; callers bring one. */
export interface EmbeddingProvider {
  readonly name: string;
  readonly model: string;
  readonly dimensions: number;
  embed(texts: readonly string[]): Promise<Float32Array[]>;
}

/** `<store>/.semantic/config.json`. Semantic search is off unless enabled. */
export interface SemanticConfig {
  enabled: boolean;
  model?: string;
}

export interface SemanticStatus {
  readonly enabled: boolean;
  readonly model: string | null;
  readonly configPath: string;
  readonly embeddingsPath: string;
  /** Stored vectors, or null when no embeddings file exists yet. */
  readonly vectors: number | null;
}

export interface SyncEmbeddingsResult {
  readonly embedded: number;
  readonly unchanged: number;
  readonly removed: number;
}
