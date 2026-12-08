import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  INDEX_ERROR_CODES,
  indexFilePath,
  openIndex,
  rebuildIndex,
  startIndex,
  type MemoryIndex,
} from "../../src/index/index.js";
import { buildTieredMatchExpressions, parseSearchQuery } from "../../src/index/query.js";
import { NOT_INSTRUCTION, NOT_SUPERSEDED } from "../../src/index/schema.js";
import {
  generateId,
  memoryFilePath,
  writeMemoryFile,
  type MemoryFile,
} from "../../src/store/index.js";
import { ToolContext } from "../../src/tools/context.js";

const tempDirs: string[] = [];
const openHandles: MemoryIndex[] = [];
const openContexts: ToolContext[] = [];

async function createTempStore(prefix = "memoir-s1-"): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function track<T extends MemoryIndex>(index: T): T {
  openHandles.push(index);
  return index;
}

let clock = Date.UTC(2026, 11, 1, 0, 0, 0);
function makeNote(overrides: Partial<MemoryFile> = {}): MemoryFile {
  clock += 1_000;
  return {
    id: generateId(clock),
    project: "alpha",
    tags: ["note"],
    writer: "claude-code",
    created: new Date(clock).toISOString().replace(/\.\d{3}Z$/, "Z"),
    status: "active",
    body: `Default note body ${clock}.`,
    ...overrides,
  };
}

function oracleScopedSearch(
  dbPath: string,
  projects: readonly string[],
  query: string,
  limit = 10,
): string[] {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(
      "CREATE VIRTUAL TABLE temp.oracle_fts USING fts5(content, tags, code, tokenize='unicode61')",
    );
    db.prepare(
      `INSERT INTO temp.oracle_fts (rowid, content, tags, code)
       SELECT f.rowid, f.content, f.tags, f.code
       FROM memories_fts f
       JOIN memories m ON m.rowid = f.rowid
       WHERE m.project IN (SELECT value FROM json_each(?))`,
    ).run(JSON.stringify(projects));
    const parsed = parseSearchQuery(query);
    const tiers = buildTieredMatchExpressions(parsed.terms, parsed.operators);
    const runTier = (expr: string, take: number): string[] =>
      (
        db
          .prepare(
            `SELECT m.id
             FROM oracle_fts
             JOIN memories m ON m.rowid = oracle_fts.rowid
             WHERE oracle_fts MATCH ?
               AND m.project IN (SELECT value FROM json_each(?))
               AND ${NOT_SUPERSEDED}
               AND ${NOT_INSTRUCTION}
             ORDER BY bm25(oracle_fts) ASC, m.created DESC, m.id DESC
             LIMIT ?`,
          )
          .all(expr, JSON.stringify(projects), take) as { id: string }[]
      ).map((r) => r.id);

    const t1 = runTier(tiers.tier1!, limit + 1);
    let t2: string[] = [];
    if (tiers.tier2 !== null && t1.length < limit + 1) {
      const seen = new Set(t1);
      t2 = runTier(tiers.tier2, limit + 1 + t1.length)
        .filter((id) => !seen.has(id))
        .slice(0, limit + 1 - t1.length);
    }
    if (t1.length > 0 || t2.length > 0 || tiers.tier3 === null) {
      return [...t1, ...t2].slice(0, limit);
    }
    return runTier(tiers.tier3, limit);
  } finally {
    db.close();
  }
}

afterEach(async () => {
  while (openContexts.length > 0) {
    await openContexts.pop()?.close();
  }
  while (openHandles.length > 0) {
    openHandles.pop()?.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
  }
});

describe("Draft S1: O(1) deferred open, verify-on-read, and persistent scoped FTS5", () => {
  it("isolates deferred superseder verification by project and verification stamp", async () => {
    const store = await createTempStore();
    const alpha = makeNote({ body: "Walrus in the healthy project." });
    const beta = makeNote({ project: "beta" });
    const replacement = makeNote({ project: "beta", supersedes: [beta.id] });
    for (const note of [alpha, beta, replacement])
      await writeMemoryFile(store, note);
    await rebuildIndex(store, { logger: () => {} });
    const index = track(
      await openIndex(store, { mode: "readonly", verify: "deferred" }),
    );
    expect(index.list({ projects: ["alpha", "beta"] }).items).toHaveLength(2);

    const db = new DatabaseSync(indexFilePath(store));
    try {
      db.prepare(
        "UPDATE memory_supersedes SET superseder_created = ? WHERE project = 'beta'",
      ).run(alpha.created);
    } finally {
      db.close();
    }
    expect(
      index.list({ projects: ["alpha"] }).items.map((note) => note.id),
    ).toEqual([alpha.id]);
    expect(
      index
        .search({ query: "walrus", project: "alpha" })
        .results.map((note) => note.id),
    ).toEqual([alpha.id]);
    expect(
      index
        .search({ query: "tag:note", project: "alpha" })
        .results.map((note) => note.id),
    ).toEqual([alpha.id]);
    expect(index.getProject({ project: "alpha" })).not.toBeNull();
    expect(index.getById(alpha.id)?.id).toBe(alpha.id);
    expect(index.findInProject("alpha", [alpha.id])).toHaveLength(1);
    expect(index.findDuplicate("alpha", alpha.body, alpha.tags)?.id).toBe(
      alpha.id,
    );
    for (const projects of [["beta"], ["beta", "alpha"], undefined]) {
      expect(() => index.list({ projects })).toThrow(
        expect.objectContaining({ code: INDEX_ERROR_CODES.INDEX_FAILED }),
      );
    }
  });

  it("fails closed on first read when row_digest, body_hash, or FTS partner is tampered under deferred verification", async () => {
    const store = await createTempStore();
    const n1 = makeNote({ body: "First clean alpha memory about walruses." });
    const n2 = makeNote({ body: "Second clean alpha memory about penguins." });
    await writeMemoryFile(store, n1);
    await writeMemoryFile(store, n2);
    (await startIndex(store, { logger: () => {} })).index.close();

    // 1. Tamper writer column on n2 without updating row_digest.
    const tamperWriter = new DatabaseSync(indexFilePath(store));
    try {
      tamperWriter
        .prepare("UPDATE memories SET writer = 'tampered' WHERE id = ?")
        .run(n2.id);
    } finally {
      tamperWriter.close();
    }

    // Full verify rejects at open time; deferred opens in O(1) and rejects reads touching n2.
    await expect(
      openIndex(store, { mode: "readonly", verify: "full", logger: () => {} }),
    ).rejects.toMatchObject({ code: INDEX_ERROR_CODES.INDEX_FAILED });

    const deferred = track(
      await openIndex(store, {
        mode: "readonly",
        verify: "deferred",
        logger: () => {},
      }),
    );
    expect(deferred.verifyFull()).toBe(false);
    // Reading untouched n1 succeeds, reading tampered n2 fails closed across every API.
    expect(deferred.getById(n1.id)?.id).toBe(n1.id);
    expect(() => deferred.getById(n2.id)).toThrow(
      expect.objectContaining({ code: INDEX_ERROR_CODES.INDEX_FAILED }),
    );
    expect(() => deferred.list()).toThrow(
      expect.objectContaining({ code: INDEX_ERROR_CODES.INDEX_FAILED }),
    );
    expect(() => deferred.search({ query: "penguins" })).toThrow(
      expect.objectContaining({ code: INDEX_ERROR_CODES.INDEX_FAILED }),
    );
    expect(() => deferred.getProject({ project: "alpha" })).toThrow(
      expect.objectContaining({ code: INDEX_ERROR_CODES.INDEX_FAILED }),
    );
    expect(() => deferred.findInProject("alpha", [n2.id])).toThrow(
      expect.objectContaining({ code: INDEX_ERROR_CODES.INDEX_FAILED }),
    );
    expect(() =>
      deferred.findDuplicate("alpha", n2.body, n2.tags),
    ).toThrow(
      expect.objectContaining({ code: INDEX_ERROR_CODES.INDEX_FAILED }),
    );
    deferred.close();

    // 2. Rebuild cleanly, then delete n2's FTS partner (LEFT JOIN catches missing FTS row).
    await rebuildIndex(store, { logger: () => {} });
    const dropFts = new DatabaseSync(indexFilePath(store));
    try {
      const row = dropFts
        .prepare("SELECT rowid FROM memories WHERE id = ?")
        .get(n2.id) as { rowid: number };
      dropFts
        .prepare("DELETE FROM memories_fts WHERE rowid = ?")
        .run(row.rowid);
    } finally {
      dropFts.close();
    }
    const afterMissingFts = track(
      await openIndex(store, {
        mode: "readonly",
        verify: "deferred",
        logger: () => {},
      }),
    );
    expect(() => afterMissingFts.getById(n2.id)).toThrow(
      expect.objectContaining({ code: INDEX_ERROR_CODES.INDEX_FAILED }),
    );
    expect(() => afterMissingFts.list()).toThrow(
      expect.objectContaining({ code: INDEX_ERROR_CODES.INDEX_FAILED }),
    );
    afterMissingFts.close();

    // 3. Rebuild cleanly, then mutate memories_fts.content (body_hash mismatch).
    await rebuildIndex(store, { logger: () => {} });
    const mutateBody = new DatabaseSync(indexFilePath(store));
    try {
      const row = mutateBody
        .prepare("SELECT rowid FROM memories WHERE id = ?")
        .get(n2.id) as { rowid: number };
      mutateBody
        .prepare("UPDATE memories_fts SET content = 'forged body' WHERE rowid = ?")
        .run(row.rowid);
    } finally {
      mutateBody.close();
    }
    const afterBodyTamper = track(
      await openIndex(store, {
        mode: "readonly",
        verify: "deferred",
        logger: () => {},
      }),
    );
    expect(() => afterBodyTamper.search({ query: "forged" })).toThrow(
      expect.objectContaining({ code: INDEX_ERROR_CODES.INDEX_FAILED }),
    );
    expect(() => afterBodyTamper.getById(n2.id)).toThrow(
      expect.objectContaining({ code: INDEX_ERROR_CODES.INDEX_FAILED }),
    );
    afterBodyTamper.close();
  });

  it("rejects DDL tampering and edge count drift at O(1) open time and blocks forged supersede hiding", async () => {
    const store = await createTempStore();
    const target = makeNote({ body: "Important note that must stay visible." });
    const bystander = makeNote({ body: "Unrelated active note." });
    await writeMemoryFile(store, target);
    await writeMemoryFile(store, bystander);
    (await startIndex(store, { logger: () => {} })).index.close();

    // 1. Forging a memory_supersedes row without updating meta.edge_count fails at O(1) open.
    const db1 = new DatabaseSync(indexFilePath(store));
    try {
      db1
        .prepare(
          "INSERT INTO memory_supersedes (project, superseded_id, superseder_id, superseder_created) VALUES ('alpha', ?, ?, ?)",
        )
        .run(target.id, bystander.id, bystander.created);
    } finally {
      db1.close();
    }
    await expect(
      openIndex(store, {
        mode: "readonly",
        verify: "deferred",
        logger: () => {},
      }),
    ).rejects.toMatchObject({ code: INDEX_ERROR_CODES.INDEX_FAILED });

    // 2. Even if meta.edge_count is also forged, deferred read verification
    // validates every superseder edge & row and fails closed with INDEX_FAILED.
    const db2 = new DatabaseSync(indexFilePath(store));
    try {
      db2
        .prepare("UPDATE meta SET value = '1' WHERE key = 'edge_count'")
        .run();
    } finally {
      db2.close();
    }
    const deferred = track(
      await openIndex(store, {
        mode: "readonly",
        verify: "deferred",
        logger: () => {},
      }),
    );
    expect(() => deferred.list()).toThrow(/Memory index/);
    expect(() => deferred.getById(target.id)).toThrow(/Memory index/);
    expect(deferred.verifyFull()).toBe(false);
    deferred.close();

    // 3. Dropping a secondary index breaks schema_ddl_hash at O(1) open time.
    await rebuildIndex(store, { logger: () => {} });
    const db3 = new DatabaseSync(indexFilePath(store));
    try {
      db3.exec("DROP INDEX idx_memories_project_branch");
    } finally {
      db3.close();
    }
    await expect(
      openIndex(store, {
        mode: "readonly",
        verify: "deferred",
        logger: () => {},
      }),
    ).rejects.toMatchObject({ code: INDEX_ERROR_CODES.INDEX_FAILED });
  });

  it("ToolContext uses deferred open by default and full open when MEMOIR_VERIFY_FULL=1", async () => {
    const store = await createTempStore();
    const n1 = makeNote({ body: "First clean note." });
    const n2 = makeNote({ body: "Second tampered note." });
    await writeMemoryFile(store, n1);
    await writeMemoryFile(store, n2);
    (await startIndex(store, { logger: () => {} })).index.close();

    const db = new DatabaseSync(indexFilePath(store));
    try {
      db.prepare("UPDATE memories SET writer = 'tampered' WHERE id = ?").run(
        n2.id,
      );
    } finally {
      db.close();
    }

    const prev = process.env.MEMOIR_VERIFY_FULL;
    try {
      delete process.env.MEMOIR_VERIFY_FULL;
      const ctxDeferred = new ToolContext(store);
      openContexts.push(ctxDeferred);
      // Reading clean n1 works; reading tampered n2 fails closed.
      expect(await ctxDeferred.read((idx) => idx.getById(n1.id)?.id)).toBe(
        n1.id,
      );
      await expect(
        ctxDeferred.read((idx) => idx.getById(n2.id)),
      ).rejects.toMatchObject({ code: "INDEX_FAILED" });

      process.env.MEMOIR_VERIFY_FULL = "1";
      const ctxFull = new ToolContext(store);
      openContexts.push(ctxFull);
      // Full verification rejects opening even when querying only n1.
      await expect(
        ctxFull.read((idx) => idx.getById(n1.id)),
      ).rejects.toMatchObject({ code: "INDEX_FAILED" });
    } finally {
      if (prev === undefined) delete process.env.MEMOIR_VERIFY_FULL;
      else process.env.MEMOIR_VERIFY_FULL = prev;
    }
  });

  it("maintains exact D-58 BM25 parity on persistent contentless fts_s_* tables across rebuild, addMemory, delete/reconcile, and multi-project scopes", async () => {
    const store = await createTempStore();
    const alphaNotes: MemoryFile[] = [];

    // 265 notes in alpha (>= 256 threshold) and 265 skewed notes in beta so
    // unscoped BM25 differs sharply from alpha-scoped BM25.
    const alphaSpecialBodies = [
      "apple apple apple banana getUserById router",
      "apple banana banana banana getUserById cache",
      "apple mango citrus paymentRetryQueue",
      "banana kiwi tropical authTokenRefresh",
      "apple banana orange sharedTerm tieNote",
    ];
    for (let i = 0; i < 265; i += 1) {
      const body =
        i < alphaSpecialBodies.length
          ? alphaSpecialBodies[i]!
          : `alpha baseline note ${i} sharedTerm ${i % 17 === 0 ? "apple" : "filler"}`;
      const n = makeNote({
        project: "alpha",
        tags: i % 5 === 0 ? ["decision"] : ["note"],
        body,
      });
      alphaNotes.push(n);
      await writeMemoryFile(store, n);
    }
    for (let i = 0; i < 265; i += 1) {
      await writeMemoryFile(
        store,
        makeNote({
          project: "beta",
          body: `beta skewed corpus apple apple apple ${i} sharedTerm`,
        }),
      );
    }

    const started = await startIndex(store, { logger: () => {} });
    const index = track(started.index);
    expect(started.action).toBe("rebuilt");
    expect(started.stats.indexed).toBe(530);

    // Persistent contentless fts_s_* tables are created lazily on first scoped
    // search (D-95) so rebuild stays fast.
    expect(
      index.search({ query: "apple", project: "alpha", rank: "text", limit: 5 })
        .results.length,
    ).toBeGreaterThan(0);
    expect(
      index.search({ query: "apple", project: "beta", rank: "text", limit: 5 })
        .results.length,
    ).toBeGreaterThan(0);

    const inspect = new DatabaseSync(indexFilePath(store), { readOnly: true });
    try {
      const scopes = inspect
        .prepare("SELECT scope_key, table_id, state, row_count FROM fts_scopes ORDER BY scope_key")
        .all() as {
        scope_key: string;
        table_id: number;
        state: string;
        row_count: number;
      }[];
      expect(scopes).toHaveLength(2);
      expect(scopes.map((s) => [s.scope_key, s.state, s.row_count])).toEqual([
        ['["alpha"]', "ready", 265],
        ['["beta"]', "ready", 265],
      ]);
    } finally {
      inspect.close();
    }

    const queries = [
      "apple banana",
      "apple",
      "banana",
      "sharedTerm",
      "user",
      "payment retry",
    ];
    for (const query of queries) {
      const actual = index
        .search({ query, project: "alpha", rank: "text", limit: 15 })
        .results.map((r) => r.id);
      const expected = oracleScopedSearch(
        indexFilePath(store),
        ["alpha"],
        query,
        15,
      );
      expect(actual, `after rebuild: ${query}`).toEqual(expected);
    }

    // Incremental addMemory must keep fts_s_* in exact BM25 sync.
    const added = makeNote({
      project: "alpha",
      body: "apple banana banana freshlyAddedNote",
    });
    await writeMemoryFile(store, added);
    await index.addMemory("alpha", added.id);
    expect(index.verifyFull()).toBe(true);
    for (const query of [...queries, "freshlyAddedNote"]) {
      const actual = index
        .search({ query, project: "alpha", rank: "text", limit: 15 })
        .results.map((r) => r.id);
      const expected = oracleScopedSearch(
        indexFilePath(store),
        ["alpha"],
        query,
        15,
      );
      expect(actual, `after addMemory: ${query}`).toEqual(expected);
    }

    // Deleting notes and reconciling MUST maintain exact BM25 parity (via FTS5 'delete').
    for (const toDelete of [alphaNotes[0]!, alphaNotes[3]!, alphaNotes[10]!]) {
      await fs.unlink(memoryFilePath(store, "alpha", toDelete.id));
    }
    const rec = await index.reconcile();
    expect(rec.removed).toBe(3);
    expect(index.verifyFull()).toBe(true);
    for (const query of queries) {
      const actual = index
        .search({ query, project: "alpha", rank: "text", limit: 15 })
        .results.map((r) => r.id);
      const expected = oracleScopedSearch(
        indexFilePath(store),
        ["alpha"],
        query,
        15,
      );
      expect(actual, `after delete+reconcile: ${query}`).toEqual(expected);
    }

    // Multi-project persistent scope via ensureScopeFts matches oracle too.
    await writeMemoryFile(
      store,
      makeNote({ project: "gamma", body: "gamma apple banana note" }),
    );
    await index.reconcile();
    expect(index.ensureScopeFts(["alpha", "gamma"])).toBe(true);
    expect(index.verifyFull()).toBe(true);
    for (const query of ["apple banana", "gamma"]) {
      const actual = index
        .search({ query, projects: ["alpha", "gamma"], rank: "text", limit: 15 })
        .results.map((r) => r.id);
      const expected = oracleScopedSearch(
        indexFilePath(store),
        ["alpha", "gamma"],
        query,
        15,
      );
      expect(actual, `multi-project scope: ${query}`).toEqual(expected);
    }

    // Reopen read-only in deferred mode and verify queries + full check pass cleanly.
    const ro = track(
      await openIndex(store, {
        mode: "readonly",
        verify: "deferred",
        logger: () => {},
      }),
    );
    expect(ro.verifyFull()).toBe(true);
    expect(
      ro.search({ query: "apple banana", project: "alpha", rank: "text", limit: 15 })
        .results.map((r) => r.id),
    ).toEqual(oracleScopedSearch(indexFilePath(store), ["alpha"], "apple banana", 15));
  }, 30_000);

  it("drops a persistent scope table cleanly when a project shrinks below 128 notes", async () => {
    const store = await createTempStore();
    const alphaNotes: MemoryFile[] = [];
    for (let i = 0; i < 260; i += 1) {
      const n = makeNote({ project: "alpha", body: `alpha shrink test ${i}` });
      alphaNotes.push(n);
      await writeMemoryFile(store, n);
    }
    await writeMemoryFile(store, makeNote({ project: "beta", body: "beta note" }));

    const index = track((await startIndex(store, { logger: () => {} })).index);
    // Lazily materialize alpha's persistent scope via a scoped search.
    expect(
      index.search({ query: "shrink", project: "alpha", limit: 5 }).results,
    ).toHaveLength(5);
    const checkCount = () => {
      const db = new DatabaseSync(indexFilePath(store), { readOnly: true });
      try {
        return (
          db.prepare("SELECT COUNT(*) AS c FROM fts_scopes").get() as {
            c: number;
          }
        ).c;
      } finally {
        db.close();
      }
    };
    expect(checkCount()).toBe(1);

    // Delete 150 notes from alpha -> 110 left (< 128 drop threshold).
    await Promise.all(
      alphaNotes
        .slice(0, 150)
        .map((n) => fs.unlink(memoryFilePath(store, "alpha", n.id))),
    );
    await index.reconcile();
    expect(checkCount()).toBe(0);
    expect(index.verifyFull()).toBe(true);
    expect(
      index.search({ query: "shrink", project: "alpha", limit: 5 }).results,
    ).toHaveLength(5);
  }, 30_000);
});
