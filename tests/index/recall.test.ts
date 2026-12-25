import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  extractCodeTokens,
  INDEX_ERROR_CODES,
  indexFilePath,
  openIndex,
  parseSearchQuery,
  quoteFtsTerm,
  smartRankScore,
  type MemoryIndex,
  type SearchMemoriesOptions,
} from "../../src/index/index.js";
import { generateId, writeMemoryFile } from "../../src/store/index.js";

const dirs: string[] = [];
const handles: MemoryIndex[] = [];

afterEach(async () => {
  while (handles.length > 0) handles.pop()?.close();
  while (dirs.length > 0)
    await fs.rm(dirs.pop()!, { recursive: true, force: true });
});

const NOW = Date.UTC(2026, 11, 7, 12, 0, 0);

interface NoteSpec {
  key: string;
  body: string;
  project?: string;
  tags?: string[];
  writer?: string;
  created?: string;
  branch?: string;
}

let clock = Date.UTC(2026, 0, 1);
async function buildStore(
  notes: readonly NoteSpec[],
): Promise<{ store: string; index: MemoryIndex; ids: Map<string, string> }> {
  const store = await fs.mkdtemp(path.join(os.tmpdir(), "memoir-recall-"));
  dirs.push(store);
  const ids = new Map<string, string>();
  for (const spec of notes) {
    clock += 1000;
    const id = generateId(clock);
    ids.set(spec.key, id);
    await writeMemoryFile(store, {
      id,
      project: spec.project ?? "app",
      tags: spec.tags ?? [],
      writer: spec.writer ?? "claude-code",
      created: spec.created ?? "2026-12-01T10:00:00Z",
      status: "active",
      body: spec.body,
      ...(spec.branch !== undefined ? { git_branch: spec.branch } : {}),
    });
  }
  const index = await openIndex(store, { logger: () => {} });
  handles.push(index);
  return { store, index, ids };
}

describe("extractCodeTokens", () => {
  it("splits camelCase humps and letter/digit boundaries", () => {
    expect(extractCodeTokens("getById")).toBe("get by id");
    expect(extractCodeTokens("fetchUserProfile()")).toBe("fetch user profile");
    expect(extractCodeTokens("OAuth2Token")).toBe("o auth 2 token");
    expect(extractCodeTokens("v023Store")).toBe("v 023 store");
    expect(extractCodeTokens("sha256Text")).toBe("sha 256 text");
    expect(extractCodeTokens("HTTPServer")).toBe("http server");
  });

  it("ignores plain words, snake_case, kebab-case and paths", () => {
    expect(extractCodeTokens("plain words only")).toBe("");
    expect(extractCodeTokens("is_instruction memory-index D-85")).toBe("");
    expect(extractCodeTokens("src/index/query.ts")).toBe("");
    expect(extractCodeTokens("")).toBe("");
  });

  it("deduplicates in first-seen order and is deterministic", () => {
    const text = "getById then findById and getById again";
    expect(extractCodeTokens(text)).toBe("get by id find");
    expect(extractCodeTokens(text)).toBe(extractCodeTokens(text));
  });
});

describe("parseSearchQuery", () => {
  it("parses the six closed operators with bare and quoted values", () => {
    expect(
      parseSearchQuery(
        'cache file:src/a.ts symbol:getById decision:D-85 branch:"feat/x y" tag:decision writer:codex',
      ),
    ).toEqual({
      terms: ["cache"],
      operators: [
        { key: "file", value: "src/a.ts" },
        { key: "symbol", value: "getById" },
        { key: "decision", value: "D-85" },
        { key: "branch", value: "feat/x y" },
        { key: "tag", value: "decision" },
        { key: "writer", value: "codex" },
      ],
    });
  });

  it("keeps unknown, empty, uppercase and wholly quoted tokens literal", () => {
    for (const literal of [
      "http://example.com",
      "ERR_CODE:123",
      "foo:bar",
      "file:",
      '"tag:x"',
      "File:x",
      "project:secret",
      'file:"unterminated',
      'tag:a"b',
    ]) {
      expect(parseSearchQuery(literal), literal).toEqual({
        terms: [literal],
        operators: [],
      });
    }
  });

  it("splits free text on whitespace and NUL", () => {
    expect(parseSearchQuery("  a\tb\0c  ").terms).toEqual(["a", "b", "c"]);
  });

  it("caps operator count and value length", () => {
    const many = Array.from({ length: 17 }, (_, i) => `tag:t${i}`).join(" ");
    expect(() => parseSearchQuery(many)).toThrow(
      expect.objectContaining({ code: INDEX_ERROR_CODES.INVALID_QUERY }),
    );
    expect(
      parseSearchQuery(many.split(" ").slice(0, 16).join(" ")).operators,
    ).toHaveLength(16);
    expect(() => parseSearchQuery(`file:${"a".repeat(201)}`)).toThrow(
      expect.objectContaining({ code: INDEX_ERROR_CODES.INVALID_QUERY }),
    );
    expect(parseSearchQuery(`file:${"a".repeat(200)}`).operators).toHaveLength(
      1,
    );
  });
});

describe("inline operators in search", () => {
  it("applies file:, symbol:, decision: as must-contain constraints", async () => {
    const { index, ids } = await buildStore([
      { key: "q", body: "Tokenizer lives in src/index/query.ts now." },
      { key: "other", body: "Tokenizer notes for the ui, query planner." },
      { key: "sym", body: "Use get_by_id in the repository layer." },
      { key: "d85", body: "D-85 makes agent instructions suggestions." },
      { key: "d84", body: "D-84 removed approval waits for suggestions." },
    ]);
    const find = (query: string) =>
      index.search({ query, now: NOW }).results.map((r) => r.id);
    expect(find("file:src/index/query.ts")).toEqual([ids.get("q")]);
    expect(find("tokenizer file:src/index/query.ts")).toEqual([ids.get("q")]);
    // symbol: also matches the camelCase split of the symbol.
    expect(find("symbol:getById")).toEqual([ids.get("sym")]);
    expect(find("decision:D-85 suggestions")).toEqual([ids.get("d85")]);
    // Must-contain constraints survive the OR fallback.
    expect(find("suggestions nonexistentword decision:D-84")).toEqual([
      ids.get("d84"),
    ]);
  });

  it("gates tag:instruction exactly like an explicit instruction tag filter (D-83)", async () => {
    const { index, ids } = await buildStore([
      {
        key: "rule",
        body: "Always use pnpm.",
        tags: ["instruction"],
        writer: "user",
      },
      { key: "note", body: "We use pnpm in CI." },
    ]);
    const plain = index.search({ query: "pnpm", now: NOW });
    expect(plain.results.map((r) => r.id)).toEqual([ids.get("note")]);
    const inline = index.search({ query: "pnpm tag:instruction", now: NOW });
    const explicit = index.search({
      query: "pnpm",
      tags: ["instruction"],
      now: NOW,
    });
    expect(inline.results.map((r) => r.id)).toEqual([ids.get("rule")]);
    expect(inline).toEqual(explicit);
  });

  it("narrows by writer: and branch:, empty on conflicts", async () => {
    const { index, ids } = await buildStore([
      {
        key: "a",
        body: "Migration adds sessions.",
        writer: "codex",
        branch: "main",
      },
      { key: "b", body: "Migration order matters.", branch: "feat/x" },
    ]);
    const find = (options: Omit<SearchMemoriesOptions, "now">) =>
      index.search({ now: NOW, ...options }).results.map((r) => r.id);
    expect(find({ query: "migration writer:codex" })).toEqual([ids.get("a")]);
    expect(find({ query: "migration branch:feat/x" })).toEqual([ids.get("b")]);
    expect(find({ query: "migration writer:codex", writer: "codex" })).toEqual([
      ids.get("a"),
    ]);
    expect(
      find({ query: "migration writer:codex", writer: "claude-code" }),
    ).toEqual([]);
    expect(find({ query: "migration writer:codex writer:cursor" })).toEqual([]);
    expect(find({ query: "migration branch:main branch:feat/x" })).toEqual([]);
  });

  it("has no project: operator; scope comes only from arguments", async () => {
    const { index, ids } = await buildStore([
      { key: "mine", body: "shared secret word alpha", project: "app" },
      { key: "theirs", body: "shared secret word beta", project: "secret" },
    ]);
    const result = index.search({
      query: "project:secret",
      projects: ["app"],
      now: NOW,
    });
    // project:secret is a literal phrase "project secret": no match, no scope change.
    expect(result.results).toEqual([]);
    expect(
      index
        .search({ query: "shared", projects: ["app"], now: NOW })
        .results.map((r) => r.id),
    ).toEqual([ids.get("mine")]);
  });

  it("answers operator-only queries newest first, with limit and truncated", async () => {
    const { index, ids } = await buildStore([
      {
        key: "h1",
        body: "Handoff one.",
        tags: ["handoff"],
        branch: "main",
        created: "2026-12-01T00:00:00Z",
      },
      {
        key: "h2",
        body: "Handoff two.",
        tags: ["handoff"],
        branch: "main",
        created: "2026-12-03T00:00:00Z",
      },
      {
        key: "h3",
        body: "Handoff three.",
        tags: ["handoff"],
        branch: "main",
        created: "2026-12-02T00:00:00Z",
      },
      {
        key: "x",
        body: "Other branch.",
        tags: ["handoff"],
        branch: "dev",
        created: "2026-12-05T00:00:00Z",
      },
    ]);
    const all = index.search({ query: "branch:main tag:handoff", now: NOW });
    expect(all.results.map((r) => r.id)).toEqual(
      ["h2", "h3", "h1"].map((k) => ids.get(k)),
    );
    expect(all.truncated).toBe(false);
    const page = index.search({
      query: "branch:main tag:handoff",
      limit: 2,
      now: NOW,
    });
    expect(page.results.map((r) => r.id)).toEqual(
      ["h2", "h3"].map((k) => ids.get(k)),
    );
    expect(page.truncated).toBe(true);
  });

  it("rejects invalid rank options", async () => {
    const { index } = await buildStore([{ key: "a", body: "x" }]);
    expect(() => index.search({ query: "x", rank: "magic" as "text" })).toThrow(
      expect.objectContaining({ code: INDEX_ERROR_CODES.INVALID_FILTER }),
    );
    expect(() => index.search({ query: "x", now: Number.NaN })).toThrow(
      expect.objectContaining({ code: INDEX_ERROR_CODES.INVALID_FILTER }),
    );
  });
});

describe("tiered search and smart ranking", () => {
  const base = {
    created: "2026-12-07T00:00:00Z",
    status: "active" as const,
    writer: "claude-code",
    tags: [] as string[],
  };

  it("caps every boost at 1.35x, so 1.35x more text relevance always wins", () => {
    const boosted = smartRankScore(
      -1,
      { ...base, tags: ["decision"], git_branch: "main" },
      { nowMs: NOW, currentBranch: "main" },
    );
    expect(boosted).toBeCloseTo(1.35, 10);
    const plain = smartRankScore(
      -1.351,
      { ...base, created: "2000-01-01T00:00:00Z" },
      { nowMs: NOW },
    );
    expect(plain).toBeGreaterThan(boosted);
  });

  it("gives flagged and external notes no kind boost", () => {
    const ctx = { nowMs: NOW };
    const active = smartRankScore(-1, { ...base, tags: ["brief"] }, ctx);
    const flagged = smartRankScore(
      -1,
      { ...base, tags: ["brief"], status: "flagged" },
      ctx,
    );
    const external = smartRankScore(
      -1,
      { ...base, tags: ["pinned"], writer: "external" },
      ctx,
    );
    const none = smartRankScore(-1, base, ctx);
    expect(active).toBeCloseTo(none + 0.1, 10);
    expect(flagged).toBe(none);
    expect(external).toBe(none);
  });

  it("decays recency with a 90-day half-life against the request day", () => {
    const at = (created: string) =>
      smartRankScore(-1, { ...base, created }, { nowMs: NOW });
    expect(at("2026-12-07T00:00:00Z")).toBeCloseTo(1.15, 10);
    expect(at("2026-09-08T00:00:00Z")).toBeCloseTo(1.075, 10);
    expect(at("2027-01-01T00:00:00Z")).toBeCloseTo(1.15, 10);
    expect(at("not a date")).toBe(1);
    // Same calendar day of the request gives the same score.
    expect(
      smartRankScore(-1, base, { nowMs: Date.UTC(2026, 11, 7, 0, 0, 1) }),
    ).toBe(
      smartRankScore(-1, base, { nowMs: Date.UTC(2026, 11, 7, 23, 59, 59) }),
    );
    expect(smartRankScore(0, base, { nowMs: NOW })).toBeCloseTo(1.15e-6, 15);
  });

  it("keeps exact tier-1 hits ahead of code-only tier-2 hits", async () => {
    const { index, ids } = await buildStore([
      {
        key: "split",
        body: "fetchUserProfile caches results.",
        tags: ["decision"],
        created: "2026-12-07T00:00:00Z",
      },
      {
        key: "exact",
        body: "The user profile page is slow.",
        created: "2024-01-01T00:00:00Z",
      },
    ]);
    const results = index
      .search({ query: "user profile", now: NOW })
      .results.map((r) => r.id);
    expect(results).toEqual([ids.get("exact"), ids.get("split")]);
    const text = index
      .search({ query: "user profile", now: NOW, rank: "text" })
      .results.map((r) => r.id);
    expect(text).toEqual(results);
  });

  it("does not let out-of-scope notes change in-scope smart scores or order (D-58)", async () => {
    const inScope: NoteSpec[] = [
      {
        key: "a",
        body: "webhook retry backoff backoff",
        branch: "main",
        created: "2026-12-06T00:00:00Z",
      },
      {
        key: "b",
        body: "webhook retry for payments ledger",
        branch: "feat/pay",
        created: "2026-10-01T00:00:00Z",
        tags: ["decision"],
      },
      {
        key: "c",
        body: "webhook retry getRetryDelay helper",
        created: "2026-11-01T00:00:00Z",
      },
    ];
    const run = async (secret: NoteSpec[]) => {
      const { index, ids } = await buildStore([...inScope, ...secret]);
      const options = {
        query: "webhook retry delay",
        projects: ["app"],
        currentBranch: "feat/pay",
        now: NOW,
      };
      const byKey = new Map([...ids].map(([k, v]) => [v, k]));
      return {
        smart: index.search(options).results.map((r) => byKey.get(r.id)),
        text: index
          .search({ ...options, rank: "text" })
          .results.map((r) => byKey.get(r.id)),
      };
    };
    const quiet = await run([]);
    const noisy = await run(
      Array.from({ length: 40 }, (_, i) => ({
        key: `s${i}`,
        project: "secret",
        body: `webhook ${i % 2 === 0 ? "retry" : "delay"} webhook filler ${i}`,
        branch: "feat/pay",
        tags: ["decision"],
      })),
    );
    expect(quiet.smart.length).toBeGreaterThan(0);
    expect(noisy).toEqual(quiet);
  });
});

// ---------------------------------------------------------------------------
// 25-query recall benchmark
// ---------------------------------------------------------------------------

const CORPUS: NoteSpec[] = [
  {
    key: "fetchProfile",
    body: "fetchUserProfile() now caches responses for five minutes in the web client.",
    created: "2026-11-20T10:00:00Z",
  },
  {
    key: "profileLayout",
    body: "The profile page layout uses a two column grid on desktop; user avatars load lazily.",
    created: "2026-11-25T10:00:00Z",
  },
  {
    key: "oauth",
    body: "OAuth2Token refresh moved into authClient.refreshToken so retries share one lock.",
    created: "2026-11-10T10:00:00Z",
  },
  {
    key: "refreshDash",
    body: "Dashboard widgets refresh every minute; token budget charts refresh hourly.",
    created: "2026-11-28T10:00:00Z",
  },
  {
    key: "sha",
    body: "sha256Text hashes every note body before indexing; never hash the frontmatter.",
    created: "2026-10-01T10:00:00Z",
  },
  {
    key: "commitHash",
    body: "The git commit hash is recorded for every save so a hash can be traced.",
    created: "2026-11-30T10:00:00Z",
  },
  {
    key: "getByIdSnake",
    body: "Use get_by_id in the repository layer instead of scanning every row.",
    created: "2026-11-15T10:00:00Z",
  },
  {
    key: "getByIdIndex",
    body: "MemoryIndex.getById returns one note without a full list scan.",
    created: "2026-12-02T10:00:00Z",
  },
  {
    key: "v023",
    body: "v023Store fixtures are byte exact; regenerate them with the compat script.",
    created: "2026-11-01T10:00:00Z",
  },
  {
    key: "fixtures",
    body: "Test fixtures live under tests/fixtures; large fixtures are gitignored.",
    created: "2026-11-26T10:00:00Z",
  },
  {
    key: "lockOld",
    body: "pnpm lockfile version must stay at six.",
    created: "2025-06-01T10:00:00Z",
  },
  {
    key: "lockNew",
    body: "pnpm lockfile version is now nine after the upgrade.",
    created: "2026-12-05T10:00:00Z",
  },
  {
    key: "webhookMain",
    body: "Webhook retry uses exponential backoff.",
    branch: "main",
    created: "2026-11-30T10:00:00Z",
  },
  {
    key: "webhookPay",
    body: "Webhook retry for payment events waits for the ledger.",
    branch: "feat/payments",
    created: "2026-11-29T10:00:00Z",
  },
  {
    key: "decisionFts",
    body: "Search uses SQLite FTS5 with bm25 and no vector store.",
    tags: ["decision"],
    created: "2026-11-20T10:00:00Z",
  },
  {
    key: "chatterFts",
    body: "Asked whether SQLite FTS5 search is fast; seems fine.",
    created: "2026-12-03T10:00:00Z",
  },
  {
    key: "brief",
    body: "Memoir is a local memory server, Windows first.",
    tags: ["brief"],
    created: "2026-11-01T10:00:00Z",
  },
  {
    key: "chatterWin",
    body: "Memoir crashed once on Windows in a test.",
    created: "2026-12-06T10:00:00Z",
  },
  {
    key: "queryFile",
    body: "Rewrote the tokenizer in src/index/query.ts to keep operators out of FTS.",
    created: "2026-12-06T10:00:00Z",
  },
  {
    key: "queryUi",
    body: "The query planner in src/ui keeps an index of ts files.",
    created: "2026-12-04T10:00:00Z",
  },
  {
    key: "d85",
    body: "D-85: agent written instructions are suggestions, not rules.",
    tags: ["decision"],
    created: "2026-12-06T10:00:00Z",
  },
  {
    key: "d84",
    body: "Following D-84 the UI shows a Flagged chip for suggestions.",
    created: "2026-12-06T11:00:00Z",
  },
  {
    key: "refundPay",
    body: "Refund flow calls the ledger before emailing the receipt.",
    branch: "feat/payments",
    created: "2026-11-27T10:00:00Z",
  },
  {
    key: "refundMain",
    body: "Refund button copy changed.",
    branch: "main",
    created: "2026-12-01T10:00:00Z",
  },
  {
    key: "codexMig",
    body: "Migration 0042 adds the sessions table.",
    writer: "codex",
    created: "2026-11-12T10:00:00Z",
  },
  {
    key: "claudeMig",
    body: "Migration notes: run each migration before seeding.",
    created: "2026-11-30T10:00:00Z",
  },
  {
    key: "handoffPay",
    body: "Handoff: refunds done, receipts pending.",
    tags: ["handoff"],
    branch: "feat/payments",
    created: "2026-12-06T10:00:00Z",
  },
  {
    key: "handoffMain",
    body: "Handoff: release notes drafted.",
    tags: ["handoff"],
    branch: "main",
    created: "2026-12-07T09:00:00Z",
  },
  {
    key: "parse",
    body: "parseSearchQuery splits inline operators before quoting terms.",
    created: "2026-12-06T10:00:00Z",
  },
  {
    key: "kebab",
    body: "The memory-index module owns rebuilds.",
    created: "2026-11-01T10:00:00Z",
  },
  {
    key: "snake",
    body: "Column is_instruction is generated from tags.",
    created: "2026-11-02T10:00:00Z",
  },
  {
    key: "storePath",
    body: "Store lives at ~/.memoir/store by default.",
    created: "2026-11-03T10:00:00Z",
  },
];

const BENCHMARK: readonly { query: string; expect: string }[] = [
  { query: "user profile fetch", expect: "fetchProfile" },
  { query: "auth token refresh", expect: "oauth" },
  { query: "sha 256 hash", expect: "sha" },
  { query: "symbol:getById repository", expect: "getByIdSnake" },
  { query: "getById", expect: "getByIdIndex" },
  { query: "v023 store fixtures", expect: "v023" },
  { query: "pnpm lockfile version", expect: "lockNew" },
  { query: "webhook retry", expect: "webhookPay" },
  { query: "sqlite fts5 search", expect: "decisionFts" },
  { query: "memoir windows", expect: "brief" },
  { query: "file:src/index/query.ts", expect: "queryFile" },
  { query: "file:src/index/query.ts tokenizer", expect: "queryFile" },
  { query: "decision:D-85 suggestions", expect: "d85" },
  { query: "branch:feat/payments refund", expect: "refundPay" },
  { query: "writer:codex migration", expect: "codexMig" },
  { query: "branch:feat/payments tag:handoff", expect: "handoffPay" },
  { query: "tag:handoff receipts", expect: "handoffPay" },
  { query: "symbol:parseSearchQuery", expect: "parse" },
  { query: "search query parse", expect: "parse" },
  { query: "memory index rebuilds", expect: "kebab" },
  { query: "is instruction generated", expect: "snake" },
  { query: "memoir store default", expect: "storePath" },
  { query: "ledger refund receipt", expect: "refundPay" },
  { query: "fetchUserProfile caches", expect: "fetchProfile" },
  { query: "refresh token lock", expect: "oauth" },
];

/** What a user typed before operators existed: the operator values as plain text. */
function baselineQuery(query: string): string {
  return query.replace(
    /\b(?:file|symbol|decision|branch|tag|writer):(?:"([^"]*)"|(\S+))/g,
    (_, quoted: string | undefined, bare: string | undefined) =>
      quoted ?? bare ?? "",
  );
}

/**
 * The v0.2.3 / schema-v4 search exactly: content and tags only, no code column,
 * no operators, AND then OR, ordered by bm25 then newest.
 */
function baselineSearch(store: string, query: string): string[] {
  const source = new DatabaseSync(indexFilePath(store), { readOnly: true });
  const rows = source
    .prepare(
      `SELECT m.id AS id, m.created AS created, f.content AS content, f.tags AS tags
       FROM memories m JOIN memories_fts f ON f.rowid = m.rowid`,
    )
    .all() as { id: string; created: string; content: string; tags: string }[];
  source.close();
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(
      "CREATE VIRTUAL TABLE v4_fts USING fts5(content, tags, tokenize='unicode61')",
    );
    db.exec(
      "CREATE TABLE v4_meta (rowid INTEGER PRIMARY KEY, id TEXT, created TEXT)",
    );
    rows.forEach((row, i) => {
      db.prepare(
        "INSERT INTO v4_fts (rowid, content, tags) VALUES (?, ?, ?)",
      ).run(i + 1, row.content, row.tags);
      db.prepare(
        "INSERT INTO v4_meta (rowid, id, created) VALUES (?, ?, ?)",
      ).run(i + 1, row.id, row.created);
    });
    const terms = baselineQuery(query)
      .split(/[\s\0]+/)
      .filter(Boolean)
      .map(quoteFtsTerm);
    if (terms.length === 0) return [];
    const run = (match: string) =>
      (
        db
          .prepare(
            `SELECT m.id AS id FROM v4_fts JOIN v4_meta m ON m.rowid = v4_fts.rowid
             WHERE v4_fts MATCH ? ORDER BY bm25(v4_fts), m.created DESC, m.id DESC LIMIT 5`,
          )
          .all(match) as { id: string }[]
      ).map((r) => r.id);
    const and = run(terms.join(" AND "));
    return and.length > 0 || terms.length === 1 ? and : run(terms.join(" OR "));
  } finally {
    db.close();
  }
}

function score(ranked: string[][], expected: string[]) {
  let rr = 0;
  let top1 = 0;
  ranked.forEach((ids, i) => {
    const rank = ids.slice(0, 5).indexOf(expected[i]!) + 1;
    if (rank > 0) rr += 1 / rank;
    if (rank === 1) top1 += 1;
  });
  return {
    mrr5: Number((rr / ranked.length).toFixed(3)),
    top1: Number((top1 / ranked.length).toFixed(3)),
  };
}

describe("25-query recall benchmark", () => {
  it("improves MRR@5 and Top-1 over the v4 lexical baseline", async () => {
    expect(BENCHMARK).toHaveLength(25);
    const { store, index, ids } = await buildStore(CORPUS);
    const expected = BENCHMARK.map((c) => ids.get(c.expect)!);
    const before = BENCHMARK.map((c) => baselineSearch(store, c.query));
    const after = BENCHMARK.map((c) =>
      index
        .search({
          query: c.query,
          limit: 5,
          currentBranch: "feat/payments",
          now: NOW,
        })
        .results.map((r) => r.id),
    );
    const b = score(before, expected);
    const a = score(after, expected);
    const byId = new Map([...ids].map(([k, v]) => [v, k]));
    const misses = BENCHMARK.flatMap((c, i) =>
      after[i]![0] === expected[i]
        ? []
        : [`${c.query} -> ${after[i]!.map((id) => byId.get(id)).join(",")}`],
    );
    console.log(
      `[recall-benchmark] before MRR@5=${b.mrr5} Top-1=${b.top1} | after MRR@5=${a.mrr5} Top-1=${a.top1}` +
        (misses.length > 0 ? ` | after misses: ${misses.join("; ")}` : ""),
    );
    expect(a.mrr5).toBeGreaterThan(b.mrr5 + 0.2);
    expect(a.top1).toBeGreaterThan(b.top1 + 0.2);
    expect(a.top1).toBeGreaterThanOrEqual(0.85);
  });
});
