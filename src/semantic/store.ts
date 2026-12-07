import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { sha256Text } from "../index/hash.js";
import type {
  IndexedMemory,
  MemoryFilter,
  MemoryIndex,
  SearchMemoriesOptions,
  SearchMemoriesResult,
} from "../index/index.js";
import type {
  EmbeddingProvider,
  SemanticConfig,
  SemanticStatus,
  SyncEmbeddingsResult,
} from "./types.js";

export const SEMANTIC_DIR_NAME = ".semantic";
const LIST_PAGE = 1000;
const HYBRID_CANDIDATES = 50;
const EMBED_BATCH = 64;

export const semanticDir = (store: string) =>
  path.join(store, SEMANTIC_DIR_NAME);
export const semanticConfigPath = (store: string) =>
  path.join(semanticDir(store), "config.json");
/** Separate from index.sqlite, which a rebuild deletes; this file is rebuildable too. */
export const embeddingsPath = (store: string) =>
  path.join(semanticDir(store), "embeddings.sqlite");

export async function readSemanticConfig(
  store: string,
): Promise<SemanticConfig> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await fs.readFile(semanticConfigPath(store), "utf8"));
  } catch {
    return { enabled: false };
  }
  if (typeof parsed !== "object" || parsed === null) return { enabled: false };
  const { enabled, model } = parsed as Record<string, unknown>;
  return {
    enabled: enabled === true,
    ...(typeof model === "string" && model.length > 0 ? { model } : {}),
  };
}

async function ensureSemanticDir(store: string): Promise<void> {
  await fs.mkdir(semanticDir(store), { recursive: true });
  // Keep vectors and config out of the store's git history.
  await fs.writeFile(path.join(semanticDir(store), ".gitignore"), "*\n");
}

export async function writeSemanticConfig(
  store: string,
  config: SemanticConfig,
): Promise<void> {
  await ensureSemanticDir(store);
  const body: SemanticConfig = {
    enabled: config.enabled,
    ...(config.model !== undefined ? { model: config.model } : {}),
  };
  await fs.writeFile(
    semanticConfigPath(store),
    `${JSON.stringify(body, null, 2)}\n`,
  );
}

export async function readSemanticStatus(
  store: string,
): Promise<SemanticStatus> {
  const config = await readSemanticConfig(store);
  let vectors: number | null = null;
  try {
    await fs.access(embeddingsPath(store));
    const db = new DatabaseSync(embeddingsPath(store), { readOnly: true });
    try {
      vectors = Number(
        db.prepare("SELECT COUNT(*) AS n FROM memory_embeddings").get()?.n ?? 0,
      );
    } finally {
      db.close();
    }
  } catch {
    vectors = null;
  }
  return {
    enabled: config.enabled,
    model: config.model ?? null,
    configPath: semanticConfigPath(store),
    embeddingsPath: embeddingsPath(store),
    vectors,
  };
}

async function openEmbeddings(store: string): Promise<DatabaseSync> {
  await ensureSemanticDir(store);
  const db = new DatabaseSync(embeddingsPath(store));
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS memory_embeddings (
      id TEXT NOT NULL,
      body_hash TEXT NOT NULL,
      model TEXT NOT NULL,
      dims INTEGER NOT NULL,
      vector BLOB NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (id, model)
    );
  `);
  return db;
}

/** Every indexed note the filter allows, paged through list(). */
function listAll(index: MemoryIndex, filter: MemoryFilter): IndexedMemory[] {
  // ponytail: loads the whole scope into memory; page vectors if stores pass ~100k notes.
  const all: IndexedMemory[] = [];
  let cursor: string | undefined;
  do {
    const page = index.list({
      ...filter,
      limit: LIST_PAGE,
      ...(cursor ? { cursor } : {}),
    });
    all.push(...page.items);
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return all;
}

function toBlob(vector: Float32Array): Uint8Array {
  return new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength);
}

function fromBlob(blob: Uint8Array): Float32Array {
  // Copy so the Float32Array is aligned regardless of the source buffer.
  return new Float32Array(new Uint8Array(blob).buffer);
}

function checkVectors(
  provider: EmbeddingProvider,
  vectors: readonly Float32Array[],
  count: number,
): void {
  if (
    vectors.length !== count ||
    vectors.some((v) => v.length !== provider.dimensions)
  ) {
    throw new Error(
      `Embedding provider ${provider.name} returned the wrong number or size of vectors`,
    );
  }
}

/**
 * Embeds notes whose (id, body_hash, model) has no stored vector and deletes
 * vectors for notes no longer indexed. Superseded notes are kept.
 */
export async function syncEmbeddings(
  store: string,
  index: MemoryIndex,
  provider: EmbeddingProvider,
  options?: { now?: () => Date },
): Promise<SyncEmbeddingsResult> {
  const notes = listAll(index, { includeSuperseded: true });
  const db = await openEmbeddings(store);
  try {
    const stored = new Map(
      (
        db
          .prepare(
            "SELECT id, body_hash FROM memory_embeddings WHERE model = ?",
          )
          .all(provider.model) as { id: string; body_hash: string }[]
      ).map((row) => [row.id, row.body_hash]),
    );
    const pending = notes
      .map((note) => ({ note, hash: sha256Text(note.content) }))
      .filter(({ note, hash }) => stored.get(note.id) !== hash);

    const upsert = db.prepare(
      `INSERT OR REPLACE INTO memory_embeddings
         (id, body_hash, model, dims, vector, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    for (let i = 0; i < pending.length; i += EMBED_BATCH) {
      const batch = pending.slice(i, i + EMBED_BATCH);
      const vectors = await provider.embed(batch.map((b) => b.note.content));
      checkVectors(provider, vectors, batch.length);
      const at = (options?.now?.() ?? new Date()).toISOString();
      db.exec("BEGIN");
      batch.forEach(({ note, hash }, j) =>
        upsert.run(
          note.id,
          hash,
          provider.model,
          provider.dimensions,
          toBlob(vectors[j]!),
          at,
        ),
      );
      db.exec("COMMIT");
    }

    const live = new Set(notes.map((n) => n.id));
    const stale = [...stored.keys()].filter((id) => !live.has(id));
    const remove = db.prepare(
      "DELETE FROM memory_embeddings WHERE id = ? AND model = ?",
    );
    for (const id of stale) remove.run(id, provider.model);
    return {
      embedded: pending.length,
      unchanged: notes.length - pending.length,
      removed: stale.length,
    };
  } finally {
    db.close();
  }
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
}

/**
 * Reciprocal rank fusion. Uses only each list's ranks, never raw scores, so
 * it adds no corpus statistics beyond the two in-scope lists (D-58).
 */
export function rrfFuse(
  lexicalIds: readonly string[],
  semanticIds: readonly string[],
  k = 60,
): string[] {
  const scores = new Map<string, number>();
  const firstSeen = new Map<string, number>();
  for (const list of [lexicalIds, semanticIds]) {
    list.forEach((id, rank) => {
      scores.set(id, (scores.get(id) ?? 0) + 1 / (k + rank + 1));
      if (!firstSeen.has(id)) firstSeen.set(id, firstSeen.size);
    });
  }
  return [...scores.keys()].sort(
    (a, b) =>
      scores.get(b)! - scores.get(a)! || firstSeen.get(a)! - firstSeen.get(b)!,
  );
}

/**
 * Lexical search fused with cosine similarity over the in-scope notes only.
 * When semantic search is off, returns the lexical result unchanged.
 * Inline query operators narrow the lexical list; the semantic list uses the
 * explicit filter arguments.
 */
export async function hybridSearch(
  index: MemoryIndex,
  store: string,
  provider: EmbeddingProvider,
  options: SearchMemoriesOptions,
): Promise<SearchMemoriesResult> {
  const limit = options.limit ?? 10;
  const config = await readSemanticConfig(store);
  if (!config.enabled) return index.search(options);

  const lexical = index.search({
    ...options,
    limit: Math.max(HYBRID_CANDIDATES, limit),
  }).results;
  const { project, projects, tags, writer, status, includeSuperseded } =
    options;
  const scope = listAll(index, {
    ...(project !== undefined ? { project } : {}),
    ...(projects !== undefined ? { projects } : {}),
    ...(tags !== undefined ? { tags } : {}),
    ...(writer !== undefined ? { writer } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(includeSuperseded !== undefined ? { includeSuperseded } : {}),
  });

  const db = await openEmbeddings(store);
  let vectors: Map<string, Float32Array>;
  try {
    const read = db.prepare(
      "SELECT body_hash, vector FROM memory_embeddings WHERE id = ? AND model = ?",
    );
    vectors = new Map();
    for (const note of scope) {
      const row = read.get(note.id, provider.model) as
        { body_hash: string; vector: Uint8Array } | undefined;
      // A vector for an older body is ignored until the next sync.
      if (row && row.body_hash === sha256Text(note.content)) {
        vectors.set(note.id, fromBlob(row.vector));
      }
    }
  } finally {
    db.close();
  }

  const [queryVector] = await provider.embed([options.query]);
  checkVectors(provider, queryVector ? [queryVector] : [], 1);
  const semantic = scope
    .filter((note) => vectors.has(note.id))
    .map((note) => ({
      id: note.id,
      score: cosineSimilarity(queryVector!, vectors.get(note.id)!),
    }))
    .filter((hit) => hit.score > 0)
    .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1))
    .slice(0, Math.max(HYBRID_CANDIDATES, limit))
    .map((hit) => hit.id);

  const byId = new Map<string, IndexedMemory>(
    [...scope, ...lexical].map((note) => [note.id, note]),
  );
  const fused = rrfFuse(
    lexical.map((note) => note.id),
    semantic,
  );
  return {
    results: fused.slice(0, limit).map((id) => byId.get(id)!),
    truncated: fused.length > limit,
  };
}
