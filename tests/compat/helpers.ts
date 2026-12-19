/**
 * Shared helpers for the v0.2.3 compatibility harness.
 *
 * The byte-exact v0.2.3 store lives in fixtures/v0.2.3-store.json (relative
 * POSIX path -> exact UTF-8 LF content) and is materialized into os.tmpdir()
 * per test. Nothing here ever writes into the repo.
 */
import { execFileSync, spawn } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";
import {
  indexFilePath,
  rebuildIndex,
  type MemoryIndex,
} from "../../src/index/index.js";
import {
  buildTieredMatchExpressions,
  parseSearchQuery,
  smartRankScore,
} from "../../src/index/query.js";

export const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
export const CLI_ENTRY = path.join(REPO_ROOT, "dist", "cli", "main.js");
export const CLI_SOURCE_ENTRY = path.join(REPO_ROOT, "src", "cli", "main.ts");
const CLI_SOURCE_LAUNCH = path.join(REPO_ROOT, "src", "cli", "main.js");
const SOURCE_LOADER = new URL("../tools/source-loader.mjs", import.meta.url);
const REGISTER_LOADER =
  "data:text/javascript," +
  encodeURIComponent(
    `import { register } from "node:module"; register(${JSON.stringify(SOURCE_LOADER.href)});`,
  );

const FIXTURE_PATH = fileURLToPath(
  new URL("./fixtures/v0.2.3-store.json", import.meta.url),
);

export interface StoreFixture {
  version: string;
  files: Record<string, string>;
}

export function loadV023Fixture(): StoreFixture {
  const parsed: unknown = JSON.parse(fsSync.readFileSync(FIXTURE_PATH, "utf8"));
  return parsed as StoreFixture;
}

/** Stable ids of the fixture notes, keyed by role. */
export const FIXTURE_IDS = {
  alphaActive: "0000000000000000001JCV0231",
  alphaSuperseded: "0000000000000000001JCV0232",
  alphaSuperseding: "0000000000000000001JCV0233",
  alphaBrief: "0000000000000000001JCV0234",
  alphaUserInstruction: "0000000000000000001JCV0235",
  alphaPromotedInstruction: "0000000000000000001JCV0236",
  alphaSuggestion: "0000000000000000001JCV0237",
  alphaHandoffMain: "0000000000000000001JCV0238",
  alphaHandoffPayments: "0000000000000000001JCV0239",
  alphaFlagged: "0000000000000000001JCV023A",
  betaNote: "0000000000000000001JCV023B",
  globalInstruction: "0000000000000000001JCV023C",
  globalNote: "0000000000000000001JCV023D",
  heldNote: "0000000000000000001JCV023E",
} as const;

function git(store: string, args: string[]): void {
  execFileSync("git", args, { cwd: store, stdio: "pipe", windowsHide: true });
}

export interface MaterializedStore {
  readonly root: string;
  readonly store: string;
  readonly home: string;
  snapshotDiskFiles(): Promise<Record<string, string>>;
  cleanup(): Promise<void>;
}

/**
 * Writes every fixture file into a fresh temp dir. `withGit` commits all
 * non-ignored files on branch main (so the index trusts the recorded writers);
 * `buildIndex` runs a full rebuildIndex afterwards.
 */
export async function materializeV023Store(
  options: { withGit?: boolean; buildIndex?: boolean } = {},
): Promise<MaterializedStore> {
  const fixture = loadV023Fixture();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "memoir-compat-"));
  const store = path.join(root, "store");
  const home = path.join(root, "home");
  try {
    await fs.mkdir(store, { recursive: true });
    await fs.mkdir(home, { recursive: true });
    for (const [rel, content] of Object.entries(fixture.files)) {
      const target = path.join(store, ...rel.split("/"));
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, content, "utf8");
    }
    if (options.withGit) {
      git(store, ["init", "-q", "-b", "main"]);
      git(store, ["config", "user.name", "Memoir Compat"]);
      git(store, ["config", "user.email", "compat@example.invalid"]);
      git(store, ["config", "core.autocrlf", "false"]);
      git(store, ["add", "-A"]);
      git(store, ["commit", "-q", "-m", "v0.2.3 compatibility fixture"]);
    }
    if (options.buildIndex) await rebuildIndex(store);
  } catch (error) {
    await fs
      .rm(root, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      })
      .catch(() => {});
    throw error;
  }
  return {
    root,
    store,
    home,
    snapshotDiskFiles: () => snapshotDiskFiles(store),
    cleanup: () =>
      fs.rm(root, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      }),
  };
}

/**
 * Every markdown and yaml file under the store (excluding .git/.index), as a
 * sorted relative-POSIX-path -> exact-content record, so tests can assert
 * byte-for-byte immutability of v0.2.3 files on disk.
 */
export async function snapshotDiskFiles(
  store: string,
): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  async function walk(dir: string): Promise<void> {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === ".git" || entry.name === ".index") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile() && /\.(?:md|yaml)$/u.test(entry.name)) {
        const rel = path.relative(store, full).split(path.sep).join("/");
        out[rel] = await fs.readFile(full, "utf8");
      }
    }
  }
  await walk(store);
  return Object.fromEntries(
    Object.entries(out).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
}

// ---------------------------------------------------------------------------
// Dynamic-value normalization (cross-platform, cross-run determinism)
// ---------------------------------------------------------------------------

const ULID_RE = /\b[0-7][0-9A-HJKMNP-TV-Z]{25}\b/gu;
const ISO_RE =
  /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})\b/gu;
const SHA_RE = /\b[0-9a-f]{40}\b/gu;
const SHA12_RE = /\b[0-9a-f]{12}\b/gu;
const AGE_RE = /, (?:today|1 day ago|\d+ days ago)\)/gu;
const SENTINEL_START = "\u{E000}";
const SENTINEL_END = "\u{E001}";

/** Content inside the fixture that would otherwise look dynamic. */
function collectStatics(): string[] {
  const fixture = loadV023Fixture();
  const found = new Set<string>();
  for (const content of Object.values(fixture.files)) {
    for (const re of [ULID_RE, ISO_RE, SHA_RE]) {
      for (const match of content.matchAll(re)) found.add(match[0]);
    }
    for (const match of content.matchAll(/^git_commit: ([0-9a-f]+)$/gmu)) {
      const commit = match[1]!;
      found.add(commit);
      found.add(commit.slice(0, 12));
    }
  }
  return [...found];
}

let staticsCache: string[] | undefined;

export type Replacement = readonly [needle: string, replacement: string];

/**
 * Deterministically replaces run-specific values in text: fixture-protected
 * statics stay verbatim, then the caller's literal replacements (store/home
 * paths, runtime ids, ...) apply, then ISO timestamps become `<ISO>`, 40-hex
 * commit SHAs `<SHA>`, 12-hex prefixes `<SHA12>`, runtime ULIDs `<ULID_n>` in
 * first-appearance order, and handoff ages `<AGE>`. Lines that only exist on
 * one platform (`Memoir icon:` on Windows) are dropped.
 */
export function normalizeText(
  text: string,
  replacements: readonly Replacement[] = [],
): string {
  const statics = (staticsCache ??= collectStatics());
  let out = text.replace(/\r\n/gu, "\n").replace(/\r/gu, "\n");
  out = out
    .split("\n")
    .filter((line) => !line.startsWith("Memoir icon:"))
    .join("\n");

  const sentinels: string[] = [];
  const protect = (needle: string): void => {
    if (!out.includes(needle)) return;
    const index = sentinels.length;
    sentinels.push(needle);
    out = out.split(needle).join(`${SENTINEL_START}${index}${SENTINEL_END}`);
  };
  for (const needle of statics) protect(needle);

  const ordered = [...replacements].sort((a, b) => b[0].length - a[0].length);
  for (const [needle, replacement] of ordered) {
    if (needle.length === 0) continue;
    out = out.split(needle).join(replacement);
    // Paths embedded in printed JSON double their backslashes.
    const escaped = needle.replace(/\\/g, "\\\\");
    if (escaped !== needle) out = out.split(escaped).join(replacement);
  }
  // The rest of a replaced path keeps platform-native separators (doubled in
  // printed JSON); pin every one of them to `/`.
  out = out.replace(
    /(<[A-Z0-9_]+>)([\\\/][^"'`\s]*)/gu,
    (match, placeholder: string, tail: string) =>
      placeholder + tail.replace(/\\\\|\\/g, "/"),
  );

  out = out.replace(ISO_RE, "<ISO>");
  out = out.replace(SHA_RE, "<SHA>");
  out = out.replace(SHA12_RE, "<SHA12>");
  const ulids = new Map<string, string>();
  out = out.replace(ULID_RE, (match) => {
    let slot = ulids.get(match);
    if (slot === undefined) {
      slot = `<ULID_${ulids.size + 1}>`;
      ulids.set(match, slot);
    }
    return slot;
  });
  out = out.replace(AGE_RE, ", <AGE>)");

  for (let index = 0; index < sentinels.length; index += 1) {
    out = out
      .split(`${SENTINEL_START}${index}${SENTINEL_END}`)
      .join(sentinels[index]!);
  }
  return out;
}

const OPAQUE_KEYS = new Set(["next_cursor", "nextCursor", "cursor"]);
const SESSION_KEYS = new Set(["session"]);

/** Deep-walking variant of normalizeText for structured capture objects. */
export function normalizeDynamic<T>(
  value: T,
  replacements: readonly Replacement[] = [],
): T {
  const walk = (input: unknown, key: string | undefined): unknown => {
    if (typeof input === "string") {
      if (key !== undefined && OPAQUE_KEYS.has(key)) return "<CURSOR>";
      if (key !== undefined && SESSION_KEYS.has(key)) return "<SESSION>";
      return normalizeText(input, replacements);
    }
    if (Array.isArray(input)) return input.map((item) => walk(item, undefined));
    if (typeof input === "object" && input !== null) {
      return Object.fromEntries(
        Object.entries(input).map(([k, v]) => [k, walk(v, k)]),
      );
    }
    return input;
  };
  return walk(value, undefined) as T;
}

// ---------------------------------------------------------------------------
// D-58 scoped BM25 differential oracle
// ---------------------------------------------------------------------------

const ORACLE_SUPERSEDED_BY = `(
  SELECT n.id FROM oracle_meta n, json_each(n.extra, '$.supersedes') j
  WHERE n.status = 'active' AND n.project = m.project AND j.value = m.id
  ORDER BY n.created DESC, n.id DESC LIMIT 1
)`;
const ORACLE_NOT_INSTRUCTION = `NOT EXISTS (
  SELECT 1 FROM json_each(m.tags) t WHERE t.value = 'instruction'
)`;

interface OracleRow {
  rowid: number | bigint;
  id: string;
  project: string;
  tags: string;
  writer: string;
  created: string;
  status: string;
  extra: string;
  content: string;
  code: string;
}

interface OracleHit {
  id: string;
  bm25: number;
  tags: string;
  writer: string;
  created: string;
  status: string;
  extra: string;
}

/**
 * D-58 differential oracle: re-runs a scoped search against a fresh, reference
 * SQLite temp-FTS5 table populated only with the scoped project rows, and
 * asserts `index.search` returns the same ids in the same order, for both
 * `rank: "text"` (pure bm25 per tier) and `rank: "smart"` (row-local rerank of
 * the same bm25 candidates). Later PRs (S1/S3) import and run this oracle.
 * Free-text queries only: operators and filters are not mirrored.
 */
export function assertScopedRankingMatchesTempOracle(
  store: string,
  index: MemoryIndex,
  query: string,
  scope: { project?: string; projects?: readonly string[] },
  limit = 10,
): void {
  const projects =
    scope.project !== undefined
      ? [scope.project]
      : [...(scope.projects ?? [])].sort();
  const now = Date.UTC(2026, 11, 7);
  const actualText = index.search({ query, projects, limit, rank: "text" });
  const actualSmart = index.search({ query, projects, limit, now });

  const source = new DatabaseSync(indexFilePath(store), { readOnly: true });
  let rows: OracleRow[];
  try {
    rows = source
      .prepare(
        `SELECT m.rowid AS rowid, m.id AS id, m.project AS project,
                m.tags AS tags, m.writer AS writer, m.created AS created,
                m.status AS status, m.extra AS extra, f.content AS content,
                f.code AS code
         FROM memories m JOIN memories_fts f ON f.rowid = m.rowid
         WHERE m.project IN (SELECT value FROM json_each(?))`,
      )
      .all(JSON.stringify(projects)) as unknown as OracleRow[];
  } finally {
    source.close();
  }

  const oracle = new DatabaseSync(":memory:");
  try {
    oracle.exec(
      "CREATE VIRTUAL TABLE temp.oracle_fts USING fts5(content, tags, code, tokenize='unicode61')",
    );
    oracle.exec(
      `CREATE TABLE oracle_meta (
         rowid INTEGER PRIMARY KEY, id TEXT NOT NULL, project TEXT NOT NULL,
         writer TEXT NOT NULL, created TEXT NOT NULL, status TEXT NOT NULL,
         tags TEXT NOT NULL, extra TEXT NOT NULL
       )`,
    );
    const insertFts = oracle.prepare(
      "INSERT INTO oracle_fts (rowid, content, tags, code) VALUES (?, ?, ?, ?)",
    );
    const insertMeta = oracle.prepare(
      "INSERT INTO oracle_meta (rowid, id, project, writer, created, status, tags, extra) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );
    for (const row of rows) {
      insertFts.run(row.rowid, row.content, row.tags, row.code);
      insertMeta.run(
        row.rowid,
        row.id,
        row.project,
        row.writer,
        row.created,
        row.status,
        row.tags,
        row.extra,
      );
    }

    const parsed = parseSearchQuery(query);
    const tiers = buildTieredMatchExpressions(parsed.terms, parsed.operators);
    if (tiers.tier1 === null) {
      expect(actualText.results).toEqual([]);
      return;
    }
    const runQuery = (matchExpr: string, take: number): OracleHit[] =>
      oracle
        .prepare(
          `SELECT m.id AS id, bm25(oracle_fts) AS bm25, m.tags AS tags,
                  m.writer AS writer, m.created AS created,
                  m.status AS status, m.extra AS extra
           FROM oracle_fts
           JOIN oracle_meta m ON m.rowid = oracle_fts.rowid
           WHERE oracle_fts MATCH ?
             AND ${ORACLE_NOT_INSTRUCTION}
             AND ${ORACLE_SUPERSEDED_BY} IS NULL
           ORDER BY bm25(oracle_fts) ASC, m.created DESC, m.id DESC
           LIMIT ?`,
        )
        .all(matchExpr, take) as unknown as OracleHit[];
    const runTiers = (cap: number): OracleHit[][] => {
      const tier1 = runQuery(tiers.tier1!, cap);
      let tier2: OracleHit[] = [];
      if (tiers.tier2 !== null && tier1.length < cap) {
        const seen = new Set(tier1.map((hit) => hit.id));
        tier2 = runQuery(tiers.tier2, cap + tier1.length)
          .filter((hit) => !seen.has(hit.id))
          .slice(0, cap - tier1.length);
      }
      if (tier1.length > 0 || tier2.length > 0 || tiers.tier3 === null) {
        return [tier1, tier2];
      }
      return [runQuery(tiers.tier3, cap)];
    };
    const ids = (hits: OracleHit[]): string[] =>
      hits.slice(0, limit).map((hit) => hit.id);

    expect(
      actualText.results.map((memory) => memory.id),
      `text ranking for ${JSON.stringify(query)} must match the temp-FTS5 oracle`,
    ).toEqual(ids(runTiers(limit + 1).flat()));

    const smart = runTiers(Math.max(200, limit + 1)).flatMap((hits) =>
      hits
        .map((hit) => {
          const extra = JSON.parse(hit.extra) as { git_branch?: unknown };
          const score = smartRankScore(
            hit.bm25,
            {
              created: hit.created,
              status: hit.status as "active" | "flagged",
              writer: hit.writer,
              tags: JSON.parse(hit.tags) as string[],
              ...(typeof extra.git_branch === "string"
                ? { git_branch: extra.git_branch }
                : {}),
            },
            { nowMs: now },
          );
          return { hit, score };
        })
        .sort(
          (a, b) =>
            b.score - a.score ||
            (b.hit.created < a.hit.created
              ? -1
              : b.hit.created > a.hit.created
                ? 1
                : 0) ||
            (b.hit.id < a.hit.id ? -1 : b.hit.id > a.hit.id ? 1 : 0),
        )
        .map(({ hit }) => hit),
    );
    expect(
      actualSmart.results.map((memory) => memory.id),
      `smart ranking for ${JSON.stringify(query)} must match the temp-FTS5 oracle`,
    ).toEqual(ids(smart));
  } finally {
    oracle.close();
  }
}

// ---------------------------------------------------------------------------
// CLI child-process runner
// ---------------------------------------------------------------------------

export interface CliResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface CliOptions {
  readonly store?: string;
  readonly home?: string;
  readonly cwd?: string;
  readonly client?: string;
  readonly input?: string;
  readonly timeoutMs?: number;
}

const FIXED_CLOCK = new URL("./fixed-clock.mjs", import.meta.url).href;

/** Runs `node dist/cli/main.js <args>` with an isolated HOME/MEMOIR_HOME. */
export async function runCli(
  args: readonly string[],
  options: CliOptions = {},
): Promise<CliResult> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  for (const key of [
    "MEMOIR_HOME",
    "MEMOIR_CLIENT",
    "MEMOIR_PROJECT_DIR",
    "CLAUDE_PROJECT_DIR",
  ]) {
    delete env[key];
  }
  if (options.store !== undefined) env.MEMOIR_HOME = options.store;
  if (options.client !== undefined) env.MEMOIR_CLIENT = options.client;
  if (options.home !== undefined) {
    env.HOME = options.home;
    env.USERPROFILE = options.home;
    env.APPDATA = path.join(options.home, "AppData", "Roaming");
    env.LOCALAPPDATA = path.join(options.home, "AppData", "Local");
    env.XDG_CONFIG_HOME = path.join(options.home, ".config");
    env.CODEX_HOME = path.join(options.home, ".codex");
  }
  env.TZ = "UTC";

  const child = spawn(
    process.execPath,
    [
      "--disable-warning=ExperimentalWarning",
      "--experimental-strip-types",
      "--import",
      REGISTER_LOADER,
      "--import",
      FIXED_CLOCK,
      CLI_SOURCE_ENTRY,
      ...args,
    ],
    {
      cwd: options.cwd ?? options.home ?? os.tmpdir(),
      env,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
  child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
  const closed = new Promise<{ code: number | null }>((resolve) => {
    child.once("close", (code) => resolve({ code }));
  });
  child.stdin.write(options.input ?? "");
  child.stdin.end();
  const timeoutMs = options.timeoutMs ?? 30_000;
  const winner = await Promise.race([
    closed,
    new Promise<"timeout">((resolve) =>
      setTimeout(() => resolve("timeout"), timeoutMs),
    ),
  ]);
  if (winner === "timeout") {
    child.kill();
    await closed;
    throw new Error(`memoir ${args.join(" ")} timed out after ${timeoutMs}ms`);
  }
  return {
    code: winner.code,
    stdout: Buffer.concat(stdoutChunks).toString("utf8"),
    stderr: Buffer.concat(stderrChunks).toString("utf8"),
  };
}

// ---------------------------------------------------------------------------
// Golden files
// ---------------------------------------------------------------------------

const GOLDEN_DIR = fileURLToPath(new URL("./golden/", import.meta.url));

/**
 * Collects named captures, then either writes the golden file
 * (COMPAT_UPDATE_GOLDEN=1) or deep-equals the collected object against it.
 */
export class Golden {
  private readonly captured: Record<string, unknown> = {};

  constructor(private readonly name: string) {}

  capture(caseName: string, value: unknown): void {
    this.captured[caseName] = value;
  }

  verify(): void {
    const file = path.join(GOLDEN_DIR, this.name);
    if (process.env.COMPAT_UPDATE_GOLDEN === "1") {
      fsSync.mkdirSync(GOLDEN_DIR, { recursive: true });
      fsSync.writeFileSync(
        file,
        JSON.stringify(this.captured, null, 2) + "\n",
        "utf8",
      );
      return;
    }
    const golden: unknown = JSON.parse(fsSync.readFileSync(file, "utf8"));
    expect(this.captured).toEqual(golden);
  }
}

/** Standard path replacements for a materialized store. */
export function pathReplacements(
  materialized: MaterializedStore,
  extra: readonly Replacement[] = [],
): Replacement[] {
  const stripTrailing = (value: string) => value.replace(/[\\\/]+$/u, "");
  const replacements: Replacement[] = [
    [CLI_ENTRY, "<CLI>"],
    [CLI_SOURCE_ENTRY, "<CLI>"],
    [CLI_SOURCE_LAUNCH, "<CLI>"],
    [materialized.store, "<STORE>"],
    [materialized.home, "<HOME>"],
    [materialized.root, "<ROOT>"],
    [stripTrailing(REPO_ROOT), "<REPO>"],
    [process.execPath, "<NODE>"],
    ...extra,
  ];
  // Windows emits backslashes; some outputs resolve real paths differently.
  for (const [needle, replacement] of [...replacements]) {
    const forward = needle.split(path.sep).join("/");
    if (forward !== needle) replacements.push([forward, replacement]);
  }
  // macOS temp folders live under /var, a link to /private/var, and Memoir prints
  // the resolved path. Replace the longer real path first.
  const real: Replacement[] = [];
  for (const [needle, replacement] of replacements) {
    try {
      const resolved = fsSync.realpathSync(needle);
      if (resolved !== needle) real.push([resolved, replacement]);
    } catch {
      // Not a path on disk.
    }
  }
  return [...real, ...replacements];
}
