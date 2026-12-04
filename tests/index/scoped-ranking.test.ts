import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { openIndex, type MemoryIndex } from "../../src/index/index.js";
import { generateId, writeMemoryFile } from "../../src/store/index.js";

const dirs: string[] = [];
const handles: MemoryIndex[] = [];

afterEach(async () => {
  while (handles.length > 0) handles.pop()?.close();
  while (dirs.length > 0)
    await fs.rm(dirs.pop()!, { recursive: true, force: true });
});

let clock = Date.UTC(2026, 11, 3, 10, 0, 0);
async function note(store: string, project: string, body: string) {
  clock += 1000;
  await writeMemoryFile(store, {
    id: generateId(clock),
    project,
    tags: [],
    writer: "claude-code",
    created: new Date(clock).toISOString().replace(/\.\d{3}Z$/, "Z"),
    status: "active",
    body,
  });
}

// P2-10: a client scoped to "alpha" must not see order shifts caused by "secret".
async function rankingWith(secretTerm: string) {
  const store = await fs.mkdtemp(path.join(os.tmpdir(), "memoir-scoped-"));
  dirs.push(store);
  await note(store, "alpha", "apple apple apple banana");
  await note(store, "alpha", "apple banana banana banana");
  for (let i = 0; i < 30; i++)
    await note(store, "secret", `${secretTerm} filler ${i}`);
  const index = await openIndex(store, { logger: () => {} });
  handles.push(index);
  const scoped = index.search({ query: "apple banana", projects: ["alpha"] });
  const single = index.search({ query: "apple banana", project: "alpha" });
  const global = index.search({ query: "apple banana" });
  return {
    scoped: scoped.results.map((r) => r.content),
    single: single.results.map((r) => r.content),
    global: global.results.map((r) => r.content),
  };
}

it("ranks a scoped search only against notes in scope", async () => {
  const appleHeavy = await rankingWith("apple");
  const bananaHeavy = await rankingWith("banana");
  // Sanity: unscoped bm25 really is shifted by the other project's notes.
  expect(appleHeavy.global).not.toEqual(bananaHeavy.global);
  expect(appleHeavy.scoped).toEqual(bananaHeavy.scoped);
  expect(appleHeavy.single).toEqual(bananaHeavy.single);
  expect(appleHeavy.scoped).toEqual(appleHeavy.single);
  expect(appleHeavy.scoped).toHaveLength(2);
});

it("clears temp.scoped_fts after a scoped search", async () => {
  const store = await fs.mkdtemp(path.join(os.tmpdir(), "memoir-scoped-"));
  dirs.push(store);
  await note(store, "alpha", "apple banana");
  await note(store, "secret", "secret filler");
  const index = await openIndex(store, { logger: () => {} });
  handles.push(index);

  const res = index.search({ query: "apple", project: "alpha" });
  expect(res.results).toHaveLength(1);

  const db = (index as unknown as { db: DatabaseSync }).db;
  const row = db
    .prepare("SELECT count(*) AS count FROM temp.scoped_fts")
    .get() as { count: number };
  expect(row.count).toBe(0);
});
