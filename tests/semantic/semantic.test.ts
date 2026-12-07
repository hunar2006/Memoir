import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runSemanticCommand } from "../../src/cli/semantic.js";
import { openIndex, type MemoryIndex } from "../../src/index/index.js";
import {
  cosineSimilarity,
  embeddingsPath,
  hybridSearch,
  readSemanticConfig,
  rrfFuse,
  semanticDir,
  syncEmbeddings,
  writeSemanticConfig,
  type EmbeddingProvider,
} from "../../src/semantic/index.js";
import {
  generateId,
  memoryFilePath,
  writeMemoryFile,
} from "../../src/store/index.js";

const dirs: string[] = [];
const handles: MemoryIndex[] = [];

afterEach(async () => {
  while (handles.length > 0) handles.pop()?.close();
  while (dirs.length > 0)
    await fs.rm(dirs.pop()!, { recursive: true, force: true });
});

// Deterministic mock: each word maps to a concept; the vector counts concepts.
const CONCEPTS: readonly (readonly string[])[] = [
  ["car", "automobile", "vehicle", "sedan"],
  ["repair", "maintenance", "fix", "service"],
  ["database", "sqlite", "storage"],
  ["payment", "refund", "invoice"],
];
function mockProvider(): EmbeddingProvider & { calls: number } {
  const provider = {
    name: "mock",
    model: "mock-concepts-v1",
    dimensions: CONCEPTS.length,
    calls: 0,
    embed(texts: readonly string[]) {
      provider.calls += 1;
      return Promise.resolve(
        texts.map((text) => {
          const v = new Float32Array(CONCEPTS.length);
          for (const word of text.toLowerCase().match(/[a-z]+/g) ?? []) {
            const i = CONCEPTS.findIndex((group) => group.includes(word));
            if (i >= 0) v[i]! += 1;
          }
          return v;
        }),
      );
    },
  };
  return provider;
}

let clock = Date.UTC(2026, 5, 1);
async function note(store: string, body: string, project = "app") {
  clock += 1000;
  const id = generateId(clock);
  await writeMemoryFile(store, {
    id,
    project,
    tags: [],
    writer: "claude-code",
    created: new Date(clock).toISOString().replace(/\.\d{3}Z$/, "Z"),
    status: "active",
    body,
  });
  return id;
}

async function tempStore(): Promise<string> {
  const store = await fs.mkdtemp(path.join(os.tmpdir(), "memoir-semantic-"));
  dirs.push(store);
  return store;
}

async function open(store: string): Promise<MemoryIndex> {
  const index = await openIndex(store, { logger: () => {} });
  handles.push(index);
  return index;
}

describe("semantic search config and CLI", () => {
  it("is off by default and hybridSearch then returns the lexical result", async () => {
    const store = await tempStore();
    await note(store, "My car needs repair.");
    const index = await open(store);
    expect(await readSemanticConfig(store)).toEqual({ enabled: false });
    const provider = mockProvider();
    const options = { query: "car", now: 0 };
    expect(await hybridSearch(index, store, provider, options)).toEqual(
      index.search(options),
    );
    expect(provider.calls).toBe(0);
    await expect(fs.access(semanticDir(store))).rejects.toThrow();
  });

  it("enables and disables through the CLI, writing only the config", async () => {
    const store = await tempStore();
    let out = "";
    const io = { store, out: (t: string) => (out += t), err: () => {} };

    expect(await runSemanticCommand(["status"], io)).toBe(0);
    expect(out).toContain("semantic search: disabled");
    expect(out).toContain("downloads no embedding model");

    expect(await runSemanticCommand(["enable", "--model", "local-x"], io)).toBe(
      0,
    );
    expect(await readSemanticConfig(store)).toEqual({
      enabled: true,
      model: "local-x",
    });
    expect((await fs.readdir(semanticDir(store))).sort()).toEqual([
      ".gitignore",
      "config.json",
    ]);

    expect(await runSemanticCommand(["disable"], io)).toBe(0);
    expect(await readSemanticConfig(store)).toEqual({
      enabled: false,
      model: "local-x",
    });
    expect(await runSemanticCommand(["bogus"], io)).toBe(1);
    expect(await runSemanticCommand(["enable", "--model"], io)).toBe(1);
  });
});

describe("embedding sync", () => {
  it("embeds only new or changed bodies and drops removed notes", async () => {
    const store = await tempStore();
    const a = await note(store, "Car repair log.");
    await note(store, "SQLite storage notes.");
    const provider = mockProvider();

    let index = await open(store);
    expect(await syncEmbeddings(store, index, provider)).toEqual({
      embedded: 2,
      unchanged: 0,
      removed: 0,
    });
    expect(await syncEmbeddings(store, index, provider)).toEqual({
      embedded: 0,
      unchanged: 2,
      removed: 0,
    });
    index.close();

    // Change one body (new body_hash) and remove nothing yet.
    const file = memoryFilePath(store, "app", a);
    const raw = await fs.readFile(file, "utf8");
    await fs.writeFile(
      file,
      raw.replace("Car repair log.", "Sedan service log."),
    );
    const added = await note(store, "Refund invoice sent.");
    index = await open(store);
    expect(await syncEmbeddings(store, index, provider)).toEqual({
      embedded: 2,
      unchanged: 1,
      removed: 0,
    });
    index.close();

    await fs.rm(memoryFilePath(store, "app", added));
    index = await open(store);
    expect(await syncEmbeddings(store, index, provider)).toEqual({
      embedded: 0,
      unchanged: 2,
      removed: 1,
    });
    await expect(fs.access(embeddingsPath(store))).resolves.toBeUndefined();
  });
});

describe("cosine, RRF and hybrid recall", () => {
  it("computes cosine similarity and rank-only RRF", () => {
    const a = Float32Array.from([1, 0]);
    expect(cosineSimilarity(a, Float32Array.from([2, 0]))).toBeCloseTo(1);
    expect(cosineSimilarity(a, Float32Array.from([0, 3]))).toBe(0);
    expect(cosineSimilarity(a, Float32Array.from([0, 0]))).toBe(0);
    expect(cosineSimilarity(a, Float32Array.from([1]))).toBe(0);
    expect(rrfFuse(["x", "y"], ["y", "z"])).toEqual(["y", "x", "z"]);
    expect(rrfFuse([], [])).toEqual([]);
  });

  it("finds a synonym match the lexical search misses", async () => {
    const store = await tempStore();
    const car = await note(store, "The sedan needs service before winter.");
    await note(store, "SQLite storage is local.");
    const index = await open(store);
    const provider = mockProvider();
    await writeSemanticConfig(store, { enabled: true });
    await syncEmbeddings(store, index, provider);

    const query = { query: "automobile maintenance", now: 0 };
    expect(index.search(query).results).toEqual([]);
    const hybrid = await hybridSearch(index, store, provider, query);
    expect(hybrid.results.map((r) => r.id)).toEqual([car]);
  });

  it("never scores or returns out-of-scope vectors (D-58)", async () => {
    const build = async (withSecret: boolean) => {
      const store = await tempStore();
      clock = Date.UTC(2026, 5, 1);
      await note(store, "Car repair checklist.");
      await note(store, "Vehicle invoice archived.");
      if (withSecret) {
        for (let i = 0; i < 10; i++) {
          await note(store, `car car repair repair secret ${i}`, "secret");
        }
      }
      const index = await open(store);
      const provider = mockProvider();
      await writeSemanticConfig(store, { enabled: true });
      await syncEmbeddings(store, index, provider);
      const result = await hybridSearch(index, store, provider, {
        query: "automobile fix",
        projects: ["app"],
        now: 0,
      });
      return result.results.map((r) => [r.project, r.content]);
    };
    const quiet = await build(false);
    const noisy = await build(true);
    expect(quiet.length).toBeGreaterThan(0);
    expect(noisy.every(([project]) => project === "app")).toBe(true);
    expect(noisy).toEqual(quiet);
  });
});
