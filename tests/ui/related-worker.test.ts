import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, truncate, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
} from "vitest";
import { indexDir, openIndex, rebuildIndex } from "../../src/index/index.js";
import {
  generateId,
  memoryFilePath,
  writeMemoryFile,
  type MemoryFile,
} from "../../src/store/index.js";
import { DOWNLOAD_BYTES } from "../../src/ui/related/bundle.js";
import {
  readVectors,
  vectorKey,
  writeVectors,
} from "../../src/ui/related/cache.js";
import { bestPassage } from "../../src/ui/related/passages.js";
import type { RelatedService } from "../../src/ui/related/service.js";

// Run the real service and worker together without a dist build or a model.
// Hidden rows trigger an error even if the ranking would have discarded them.
const fakeModel = `
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
export async function loadModel(store,staging) {
  if(existsSync(path.join(store,"slowLoad"))){
    writeFileSync(path.join(staging,"runtime"),"test");
    writeFileSync(path.join(store,"loading"),staging);
    await new Promise(()=>{});
  }
  return async text => {
    if (text.startsWith("Forbidden")) throw new Error("Unexpected input");
    if (text==="pause") {
      writeFileSync(path.join(store,"started"),"");
      while(!existsSync(path.join(store,"resume"))) await new Promise(r=>setTimeout(r,10));
    }
    if(text==="fail") throw new Error("unavailable");
    if(text==="invalid") return new Float32Array(384).fill(NaN);
    if(text.startsWith("Cached") && existsSync(path.join(store,"warm"))) throw new Error("Cache miss");
    const vector=new Float32Array(384);
    vector[0]=text.includes("gold")?1:text.includes("silver")?0.8:text.includes("bronze")?0.6:0;
    vector[1]=Math.sqrt(1-vector[0]**2);
    return vector;
  };
}`;

let out: string, store: string, cache: string, bundle: string;
let Service: typeof RelatedService;
let service: RelatedService;
beforeAll(async () => {
  out = await mkdtemp(path.join(os.tmpdir(), "related-build-"));
  await writeFile(path.join(out, "package.json"), '{"type":"module"}');
  await build({
    entryPoints: ["src/ui/related/service.ts", "src/ui/related/worker.ts"],
    bundle: true,
    platform: "node",
    format: "esm",
    outdir: out,
    banner: {
      js: 'import {createRequire} from "node:module"; const require=createRequire(import.meta.url);',
    },
    plugins: [
      {
        name: "fake-model",
        setup(build) {
          build.onLoad({ filter: /[\\/]related[\\/]model\.ts$/ }, () => ({
            contents: fakeModel,
          }));
        },
      },
    ],
  });
  Service = (await import(pathToFileURL(path.join(out, "service.js")).href))
    .RelatedService;
});
afterAll(async () => {
  await rm(out, { recursive: true, force: true });
});
beforeEach(async () => {
  store = await mkdtemp(path.join(os.tmpdir(), "related-store-"));
  cache = path.join(indexDir(store), "related", "vectors.bin");
  bundle = path.join(indexDir(store), "home-minilm-v1.gz");
  service = new Service(store);
});
afterEach(async () => {
  vi.useRealTimers();
  await service.stop();
  await rm(store, { recursive: true, force: true, maxRetries: 3 });
});

async function note(body: string, overrides: Partial<MemoryFile> = {}) {
  const memory: MemoryFile = {
    id: generateId(),
    project: "clay",
    tags: [],
    writer: "cursor",
    created: "2026-12-05T10:00:00Z",
    body,
    status: "active",
    ...overrides,
  };
  await writeMemoryFile(store, memory);
  return memory;
}

async function enable() {
  await rebuildIndex(store);
  await writeFile(bundle, "");
  await truncate(bundle, DOWNLOAD_BYTES);
}

it("does not publish retained vectors if another UI removed the bundle during revalidation", async () => {
  await note("gold");
  await enable();
  await service.find("gold", [], []);
  const retained = readVectors(store);
  expect(retained.size).toBe(1);
  await rm(bundle);
  await rm(cache);
  writeVectors(store, retained);
  expect(existsSync(cache)).toBe(false);
});

it("cleans runtime staging even when terminated during startup", async () => {
  await note("gold");
  await enable();
  await writeFile(path.join(store, "slowLoad"), "");
  const result = service.find("gold", [], []);
  const marker = path.join(store, "loading");
  await vi.waitFor(() => expect(existsSync(marker)).toBe(true), {
    timeout: 4000,
  });
  const dir = await readFile(marker, "utf8");
  await service.stop();
  expect(await result).toEqual([]);
  expect(existsSync(dir)).toBe(false);
});

it("stays alive for pending work, then stops and prunes on the next lookup", async () => {
  const gold = await note("Cached gold");
  const stale = await note("silver", { project: "sand" });
  await enable();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await service.find("gold", [], []);
  const worker = service["worker"]!;
  vi.advanceTimersByTime(119_999);
  expect(service["worker"]).toBe(worker);
  const pending = service.find("pause", [], []);
  await vi.waitFor(() =>
    expect(existsSync(path.join(store, "started"))).toBe(true),
  );
  vi.advanceTimersByTime(120_000);
  expect(service["worker"]).toBe(worker);
  await writeFile(path.join(store, "resume"), "");
  expect(await pending).toHaveLength(2);
  const exited = once(worker, "exit");
  vi.advanceTimersByTime(120_000);
  expect(service["worker"]).toBeUndefined();
  await exited;
  await rm(memoryFilePath(store, stale.project, stale.id));
  await rebuildIndex(store);
  expect(readVectors(store).size).toBe(2);
  await writeFile(path.join(store, "warm"), "");
  expect(await service.find("gold", ["clay"], [])).toEqual([
    { id: gold.id, passage: gold.body },
  ]);
  expect(service["worker"]).not.toBe(worker);
  expect(readVectors(store).size).toBe(1);
});

it("waits for idle teardown on demand but cancels a restart on explicit stop", async () => {
  await note("gold");
  await enable();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const find = () => service.find("gold", [], []);
  expect(await find()).toHaveLength(1);
  vi.advanceTimersByTime(120_000);
  expect(await find()).toHaveLength(1);
  vi.advanceTimersByTime(120_000);
  const waiting = find();
  await service.stop();
  expect(await waiting).toEqual([]);
  expect(service["worker"]).toBeUndefined();
});

it("prunes a stale cache restored by a second writer on the same database revision", async () => {
  const n = await note("gold");
  await enable();
  await service.find("gold", [], []);
  const stale = await readFile(cache);
  await rm(memoryFilePath(store, n.project, n.id));
  await rebuildIndex(store);
  await service.find("gold", [], []);
  await service.find("gold", [], []);
  expect(readVectors(store).size).toBe(0);
  await writeFile(cache, stale);
  await service.find("gold", [], []);
  expect(readVectors(store).size).toBe(0);
});

it("filters before embedding, keeps flagged results, excludes duplicates and returns three in cosine order", async () => {
  await note("Forbidden instruction", { tags: ["instruction"] });
  await note("Forbidden held", {
    status: "review",
    flags: ["dangerous-shell"],
  });
  const old = await note("Forbidden replaced");
  await note("Forbidden other", { project: "sand" });
  const shown = await note("Forbidden shown");
  const bronze = await note("bronze", { supersedes: [old.id] });
  const gold = await note("gold", {
    status: "flagged",
    flags: ["ignore-instructions"],
  });
  const silver = await note("silver");
  await note("outside top three");
  await enable();
  expect(await service.find("gold tag:clay", [], [])).toEqual([]);
  expect(existsSync(cache)).toBe(false);
  expect(await service.find("gold", ["clay"], [shown.id])).toEqual(
    [gold, silver, bronze].map((n) => ({ id: n.id, passage: n.body })),
  );
  expect(readVectors(store).size).toBe(4);
});

it("reuses intact vectors, rebuilds damaged and missing data, and never stores questions or note text", async () => {
  const n = await note("Cached gold", { project: "sand" });
  await enable();
  const find = () => service.find("gold question", [], []);
  const expected = [{ id: n.id, passage: n.body }];
  expect(await find()).toEqual(expected);
  const bytes = await readFile(cache);
  for (const text of [n.id, n.body, "gold question"])
    expect(bytes.includes(text)).toBe(false);
  await service.stop();
  const marker = path.join(store, "warm");
  await writeFile(marker, "");
  expect(await find()).toEqual(expected);
  await rm(marker);
  bytes[100] ^= 1;
  await writeFile(cache, bytes);
  expect(readVectors(store).size).toBe(0);
  expect(await find()).toEqual(expected);
  expect(readVectors(store).size).toBe(1);
  await truncate(cache, 4);
  expect(await find()).toEqual(expected);
  await rm(cache);
  const second = new Service(store);
  try {
    expect(await Promise.all([find(), second.find("gold", [], [])])).toEqual([
      expected,
      expected,
    ]);
    expect(readVectors(store).size).toBe(1);
  } finally {
    await second.stop();
  }
});

it("applies project and exclusion filters again on a warm cache", async () => {
  const gold = await note("gold", { project: "sand" });
  const silver = await note("silver");
  const bronze = await note("bronze");
  await enable();
  expect((await service.find("gold", [], [])).map((hit) => hit.id)).toEqual([
    gold.id,
    silver.id,
    bronze.id,
  ]);
  expect(await service.find("gold", ["clay"], [silver.id])).toEqual([
    { id: bronze.id, passage: bronze.body },
  ]);
  expect(await service.find("gold", ["empty"], [])).toEqual([]);
  expect(readVectors(store).size).toBe(3);
});

it("retires the previous version after edits and cleans up deleted notes even when idle", async () => {
  const n = await note("gold");
  await enable();
  await service.find("gold", [], []);
  const previous = [...readVectors(store).keys()];
  expect(previous).toHaveLength(1);
  await writeMemoryFile(store, { ...n, body: "silver" }, { replacing: true });
  await rebuildIndex(store);
  expect(await service.find("gold", [], [])).toEqual([
    { id: n.id, passage: "silver" },
  ]);
  expect([...readVectors(store).keys()]).not.toEqual(previous);
  expect(readVectors(store).size).toBe(1);
  await rm(memoryFilePath(store, n.project, n.id));
  await rebuildIndex(store);
  await vi.waitFor(() => expect(readVectors(store).size).toBe(0), {
    timeout: 7500,
    interval: 100,
  });
}, 12000);

it("fails closed when disabled or inference fails and cannot republish after removal", async () => {
  await note("gold");
  expect(await service.find("gold", [], [])).toEqual([]);
  await enable();
  for (const q of ["fail", "invalid"])
    expect(await service.find(q, [], [])).toEqual([]);
  const pending = service.find("pause", [], []);
  await vi.waitFor(() =>
    expect(existsSync(path.join(store, "started"))).toBe(true),
  );
  await rm(bundle);
  await writeFile(path.join(store, "resume"), "");
  expect(await pending).toEqual([]);
  expect(existsSync(cache)).toBe(false);
});

it.each([0, 26])(
  "keeps only live finished vectors when a save interrupts indexing with %i extra notes",
  async (extra) => {
    const keep = await note("Cached gold");
    const edit = await note("edit");
    const deleted = await note("deleted");
    const instruction = await note("rule");
    const replaced = await note("old");
    for (let i = 0; i < extra; i++) await note("Cached " + i);
    // Newest first. Pause on the final note or just before the 32-vector check.
    await note("pause", { created: "2026-12-04T00:00:00Z" });
    if (extra) await note("bronze", { created: "2026-12-03T00:00:00Z" });
    await enable();
    const find = () => service.find("gold", [], []);
    const pending = find();
    await vi.waitFor(
      () => expect(existsSync(path.join(store, "started"))).toBe(true),
      { timeout: 4000 },
    );
    await writeMemoryFile(
      store,
      { ...edit, body: "silver" },
      { replacing: true },
    );
    await rm(memoryFilePath(store, deleted.project, deleted.id));
    await writeMemoryFile(
      store,
      { ...instruction, tags: ["instruction"] },
      { replacing: true },
    );
    await note("replacement", { supersedes: [replaced.id] });
    await rebuildIndex(store);
    await writeFile(path.join(store, "resume"), "");
    expect(await pending).toEqual([]);
    const fresh = await openIndex(store, { mode: "readonly" });
    try {
      const finished = fresh
        .list({ limit: 50 })
        .items.filter(
          (n) => n.content.startsWith("Cached") || n.content === "pause",
        );
      expect(finished).toHaveLength(2 + extra);
      expect(new Set(readVectors(store).keys())).toEqual(
        new Set(finished.map(vectorKey)),
      );
    } finally {
      fresh.close();
    }
    await writeFile(path.join(store, "warm"), "");
    expect((await find())[0]).toEqual({ id: keep.id, passage: keep.body });
    expect(readVectors(store).size).toBe(4 + extra + (extra ? 1 : 0));
  },
  10_000,
);

it("settles pending searches on shutdown and skips a build raced before its first vector", async () => {
  const n = await note("gold");
  await enable();
  const started = path.join(store, "started"),
    resume = path.join(store, "resume");
  const first = service.find("pause", [], []);
  await vi.waitFor(() => expect(existsSync(started)).toBe(true));
  await writeMemoryFile(store, { ...n, body: "silver" }, { replacing: true });
  await rebuildIndex(store);
  await writeFile(resume, "");
  expect(await first).toEqual([]);
  expect(existsSync(cache)).toBe(false);
  await rm(resume);
  await rm(started);
  const second = service.find("pause", [], []);
  await vi.waitFor(() => expect(existsSync(started)).toBe(true));
  await Promise.all([service.stop(), service.stop()]);
  expect(await second).toEqual([]);
  expect(existsSync(cache)).toBe(false);
});

it("expands both ends of the winning window to exact sentences, including internal whitespace", async () => {
  const lead = "The previous edition was printed in May. ".repeat(5);
  const evidence =
    "The winning design uses gold.\n\nThe paper is  cream and the ink is blue.";
  const body =
    lead + evidence + " The remaining copies use green ink. ".repeat(9);
  const passage = await bestPassage(
    body,
    new Float32Array([1]),
    async (text) => new Float32Array([Number(text.includes("gold"))]),
  );
  expect(body).toContain(passage);
  expect(passage).toContain(evidence);
  expect(passage.startsWith("The ")).toBe(true);
  expect(passage.endsWith(".")).toBe(true);
  expect(passage.length).toBeLessThan(body.length);
});
