import crypto from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { acquireSingletonLock, OS_LOCK_DIR_NAME } from "../store/os-lock.js";
import { formatAuthorIdentity, formatSaveCommitMessage } from "./messages.js";
import { runHermeticGit, withTempWorkspace } from "./runner.js";
import type { SaveMemoryStatus } from "./types.js";

export const GIT_JOURNAL_DIR_NAME = ".journal";
export const GIT_JOURNAL_DB_NAME = "commits.sqlite";
export const GIT_LOCK_DB_NAME = "git.sqlite";

const REL_PATH_PATTERN =
  /^projects\/[a-z0-9][a-z0-9-]{0,62}\/[0-9A-HJKMNP-TV-Z]{26}\.md$/;
const OID_PATTERN = /^[0-9a-f]{40,64}$/;
const BATCH_REF_PREFIX = "refs/memoir/batch-";
const IN_PROGRESS_GIT_MARKERS = [
  "MERGE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "BISECT_LOG",
  "rebase-merge",
  "rebase-apply",
] as const;

export type GitObjectFormat = "sha1" | "sha256";
export type JournalEntryState =
  | "pending"
  | "prepared"
  | "committed"
  | "external_skipped";

export interface EnqueueSaveInput {
  readonly id: string;
  readonly project: string;
  readonly relPath: string;
  readonly writer: string;
  readonly status: SaveMemoryStatus;
  readonly flags?: readonly string[];
  readonly fileBytes: Buffer;
  readonly objectFormat?: GitObjectFormat;
  /** Epoch milliseconds; used as deterministic author/committer timestamp. */
  readonly createdAtMs?: number;
}

export interface JournalRow {
  readonly seq: number;
  readonly op: "save";
  readonly id: string;
  readonly project: string;
  readonly rel_path: string;
  readonly writer: string;
  readonly status: SaveMemoryStatus;
  readonly flags_json: string;
  readonly blob_oid: string;
  readonly file_sha256: string;
  readonly commit_message: string;
  readonly created_at: number;
  readonly state: JournalEntryState;
  readonly batch_id: string | null;
  readonly commit_oid: string | null;
  readonly index_synced: number;
  readonly attempts: number;
  readonly last_error: string | null;
}

export interface JournalFlushOptions {
  readonly gitExecutable?: string;
  readonly maxBatchSize?: number;
  readonly lockTimeoutMs?: number;
  /** Relative paths currently mid-write in this process; leave pending for next flush. */
  readonly skipPaths?: ReadonlySet<string>;
}

export interface JournalFlushResult {
  readonly status: "ok" | "empty" | "deferred" | "unavailable" | "failed";
  readonly committed: number;
  readonly alreadyCommitted: number;
  readonly externalSkipped: number;
  readonly remaining: number;
  readonly tipOid?: string;
  readonly error?: string;
}

export function computeGitBlobOid(
  content: Buffer,
  objectFormat: GitObjectFormat = "sha1",
): string {
  const hash = crypto.createHash(objectFormat);
  hash.update(`blob ${content.byteLength}\0`);
  hash.update(content);
  return hash.digest("hex");
}

function sha256Bytes(bytes: Buffer): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

export function journalDbPath(storePath: string): string {
  return path.join(storePath, GIT_JOURNAL_DIR_NAME, GIT_JOURNAL_DB_NAME);
}

function gitLockPath(storePath: string): string {
  return path.join(storePath, OS_LOCK_DIR_NAME, GIT_LOCK_DB_NAME);
}

function validateRelPath(relPath: string): void {
  if (!REL_PATH_PATTERN.test(relPath)) {
    throw new Error(`Invalid journal memory path: ${relPath}`);
  }
}

function openJournalDb(storePath: string): DatabaseSync {
  const dbFile = journalDbPath(storePath);
  fsSync.mkdirSync(path.dirname(dbFile), { recursive: true });
  const db = new DatabaseSync(dbFile);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    CREATE TABLE IF NOT EXISTS journal_entries (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      op TEXT NOT NULL CHECK (op IN ('save')),
      id TEXT NOT NULL,
      project TEXT NOT NULL,
      rel_path TEXT NOT NULL,
      writer TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('active', 'flagged')),
      flags_json TEXT NOT NULL,
      blob_oid TEXT NOT NULL,
      file_sha256 TEXT NOT NULL,
      commit_message TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('pending', 'prepared', 'committed', 'external_skipped')),
      batch_id TEXT,
      commit_oid TEXT,
      index_synced INTEGER NOT NULL DEFAULT 0,
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_journal_state_seq
      ON journal_entries (state, seq);
    CREATE INDEX IF NOT EXISTS idx_journal_rel_path_state
      ON journal_entries (rel_path, state);
  `);
  return db;
}

interface HeadInfo {
  readonly kind: "symbolic" | "detached";
  readonly refName: string | null;
  readonly headOid: string | null;
}

async function hasInProgressGitOperation(storePath: string): Promise<boolean> {
  const gitDir = path.join(storePath, ".git");
  for (const marker of IN_PROGRESS_GIT_MARKERS) {
    try {
      await fs.lstat(path.join(gitDir, marker));
      return true;
    } catch {
      // Missing marker is normal.
    }
  }
  return false;
}

async function readHeadInfo(
  storePath: string,
  gitExecutable: string | undefined,
  workspace: Parameters<typeof runHermeticGit>[0]["workspace"],
): Promise<
  | { readonly ok: true; readonly head: HeadInfo; readonly objectFormat: GitObjectFormat }
  | { readonly ok: false; readonly missing: boolean; readonly error: string }
> {
  const formatRes = await runHermeticGit({
    gitExecutable,
    cwd: storePath,
    workspace,
    args: ["rev-parse", "--show-object-format"],
  });
  if (!formatRes.ok) {
    return {
      ok: false,
      missing: formatRes.missing,
      error: formatRes.missing ? "git unavailable" : formatRes.error.message,
    };
  }
  const objectFormat: GitObjectFormat =
    formatRes.stdout.trim() === "sha256" ? "sha256" : "sha1";

  const sym = await runHermeticGit({
    gitExecutable,
    cwd: storePath,
    workspace,
    args: ["symbolic-ref", "--quiet", "HEAD"],
  });
  const rev = await runHermeticGit({
    gitExecutable,
    cwd: storePath,
    workspace,
    args: ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
  });
  const headOid =
    rev.ok && OID_PATTERN.test(rev.stdout.trim()) ? rev.stdout.trim() : null;
  if (sym.ok) {
    const refName = sym.stdout.trim();
    if (!refName.startsWith("refs/heads/")) {
      return { ok: false, missing: false, error: "Unsupported symbolic HEAD ref" };
    }
    return {
      ok: true,
      objectFormat,
      head: { kind: "symbolic", refName, headOid },
    };
  }
  if (headOid === null) {
    return { ok: false, missing: false, error: "Detached unborn HEAD" };
  }
  return {
    ok: true,
    objectFormat,
    head: { kind: "detached", refName: null, headOid },
  };
}

interface GitTreeEntry {
  readonly mode: string;
  readonly oid: string;
}

async function readTreeEntries(
  storePath: string,
  treeish: string,
  paths: readonly string[],
  gitExecutable: string | undefined,
  workspace: Parameters<typeof runHermeticGit>[0]["workspace"],
): Promise<Map<string, GitTreeEntry> | null> {
  const map = new Map<string, GitTreeEntry>();
  if (paths.length === 0) return map;
  const res = await runHermeticGit({
    gitExecutable,
    cwd: storePath,
    workspace,
    args: ["ls-tree", "-z", treeish, "--", ...paths],
  });
  if (!res.ok) return null;
  for (const record of res.stdout.split("\0")) {
    if (!record) continue;
    const tab = record.indexOf("\t");
    if (tab <= 0) continue;
    const header = record.slice(0, tab);
    const filePath = record.slice(tab + 1);
    const parts = header.split(" ");
    if (parts.length === 3 && OID_PATTERN.test(parts[2]!)) {
      map.set(filePath, { mode: parts[0]!, oid: parts[2]! });
    }
  }
  return map;
}

interface IndexStageEntry extends GitTreeEntry {
  readonly hasConflict: boolean;
}

async function readIndexStageEntries(
  storePath: string,
  paths: readonly string[],
  gitExecutable: string | undefined,
  workspace: Parameters<typeof runHermeticGit>[0]["workspace"],
): Promise<Map<string, IndexStageEntry> | null> {
  const map = new Map<string, IndexStageEntry>();
  if (paths.length === 0) return map;
  const res = await runHermeticGit({
    gitExecutable,
    cwd: storePath,
    workspace,
    args: ["ls-files", "--stage", "-z", "--", ...paths],
  });
  if (!res.ok) return null;
  for (const record of res.stdout.split("\0")) {
    if (!record) continue;
    const tab = record.indexOf("\t");
    if (tab <= 0) continue;
    const header = record.slice(0, tab);
    const filePath = record.slice(tab + 1);
    const parts = header.split(" ");
    if (parts.length !== 3 || !OID_PATTERN.test(parts[1]!)) continue;
    const stage = parts[2];
    if (stage === "0") {
      const existing = map.get(filePath);
      map.set(filePath, {
        mode: parts[0]!,
        oid: parts[1]!,
        hasConflict: existing?.hasConflict ?? false,
      });
    } else if (stage === "1" || stage === "2" || stage === "3") {
      const existing = map.get(filePath);
      map.set(filePath, {
        mode: existing?.mode ?? parts[0]!,
        oid: existing?.oid ?? parts[1]!,
        hasConflict: true,
      });
    }
  }
  return map;
}

async function statGitIndexStamp(storePath: string): Promise<string | null> {
  const indexLock = path.join(storePath, ".git", "index.lock");
  if (await fs.lstat(indexLock).then(() => true, () => false)) {
    return null;
  }
  try {
    const st = await fs.lstat(path.join(storePath, ".git", "index"), {
      bigint: true,
    });
    if (st.isSymbolicLink() || !st.isFile()) return null;
    return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    return code === "ENOENT" ? "missing" : null;
  }
}

async function cleanupBatchRefs(
  storePath: string,
  gitExecutable: string | undefined,
  workspace: Parameters<typeof runHermeticGit>[0]["workspace"],
): Promise<void> {
  const listed = await runHermeticGit({
    gitExecutable,
    cwd: storePath,
    workspace,
    args: ["for-each-ref", "--format=%(refname)", BATCH_REF_PREFIX],
  });
  if (!listed.ok) return;
  const refs = listed.stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.startsWith(BATCH_REF_PREFIX));
  if (refs.length === 0) return;
  const stdin = refs.map((ref) => `delete ${ref}\n`).join("");
  await runHermeticGit({
    gitExecutable,
    cwd: storePath,
    workspace,
    args: ["update-ref", "--stdin"],
    stdin,
  });
}

function buildFastImportStream(
  batchRef: string,
  parentOid: string | null,
  items: readonly { readonly row: JournalRow; readonly bytes: Buffer }[],
): Buffer {
  const chunks: Buffer[] = [];
  for (let idx = 0; idx < items.length; idx += 1) {
    const { row, bytes } = items[idx]!;
    const mark = idx + 1;
    const author = formatAuthorIdentity(row.writer);
    const epochSec = Math.max(0, Math.floor(row.created_at / 1000));
    const msgBuf = Buffer.from(row.commit_message, "utf8");

    const lines = [
      `commit ${batchRef}`,
      `mark :${mark}`,
      `author ${author.name} <${author.email}> ${epochSec} +0000`,
      `committer ${author.name} <${author.email}> ${epochSec} +0000`,
      `data ${msgBuf.byteLength}`,
    ];
    chunks.push(Buffer.from(`${lines.join("\n")}\n`, "utf8"));
    chunks.push(msgBuf);
    chunks.push(Buffer.from("\n", "utf8"));
    if (idx === 0 && parentOid !== null) {
      chunks.push(Buffer.from(`from ${parentOid}\n`, "utf8"));
    }
    chunks.push(
      Buffer.from(
        `M 100644 inline ${row.rel_path}\ndata ${bytes.byteLength}\n`,
        "utf8",
      ),
    );
    chunks.push(bytes);
    chunks.push(Buffer.from("\n\n", "utf8"));
  }
  chunks.push(Buffer.from("done\n", "utf8"));
  return Buffer.concat(chunks);
}

function parseMarksFile(raw: string): Map<number, string> {
  const marks = new Map<number, string>();
  for (const line of raw.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith(":")) continue;
    const space = trimmed.indexOf(" ");
    if (space <= 1) continue;
    const mark = Number(trimmed.slice(1, space));
    const oid = trimmed.slice(space + 1).trim();
    if (Number.isSafeInteger(mark) && OID_PATTERN.test(oid)) {
      marks.set(mark, oid);
    }
  }
  return marks;
}

export interface GitJournal {
  enqueueSave(input: EnqueueSaveInput): number;
  pendingCount(): number;
  hasUncommittedPath(relPath: string): boolean;
  listPending(limit?: number): JournalRow[];
  flush(options?: JournalFlushOptions): Promise<JournalFlushResult>;
  close(): void;
}

/**
 * Standalone durable git commit journal (`<store>/.journal/commits.sqlite`, D-93).
 * Lives outside `.index/` so index rebuilds never drop pending commit intents.
 * Flushes pending saves in a single hermetic `git fast-import` batch while
 * preserving 1 commit per save, exact SPEC 11.4 messages/authorship, atomic CAS
 * ref updates, and safe `.git/index` updates that never clobber user staged edits.
 */
export function openGitJournal(storePath: string): GitJournal {
  const db = openJournalDb(storePath);
  let closed = false;

  const ensureOpen = (): DatabaseSync => {
    if (closed) {
      throw new Error("Git journal is closed");
    }
    return db;
  };

  const syncPathsToGitIndex = async (
    entries: readonly {
      readonly relPath: string;
      readonly blobOid: string;
      readonly commitOid?: string | null;
    }[],
    preBatchHeadOid: string | null,
    gitExecutable: string | undefined,
    workspace: Parameters<typeof runHermeticGit>[0]["workspace"],
    recover = false,
  ): Promise<boolean> => {
    if (entries.length === 0) return true;
    if (recover && preBatchHeadOid === null) return true;
    const beforeStamp = await statGitIndexStamp(storePath);
    if (beforeStamp === null) return false;
    const paths = entries.map((e) => e.relPath);
    paths.forEach(validateRelPath);
    const recoveredHead = recover
      ? await readTreeEntries(
          storePath,
          "HEAD",
          paths,
          gitExecutable,
          workspace,
        )
      : null;
    if (recover && recoveredHead === null) return false;
    const currentIndex = await readIndexStageEntries(
      storePath,
      paths,
      gitExecutable,
      workspace,
    );
    if (currentIndex === null) return false;
    const preBatchTree =
      !recover && preBatchHeadOid !== null
        ? await readTreeEntries(
            storePath,
            preBatchHeadOid,
            paths,
            gitExecutable,
            workspace,
          )
        : new Map<string, GitTreeEntry>();
    if (preBatchTree === null) return false;

    const eligible: { relPath: string; blobOid: string }[] = [];
    for (const { relPath, blobOid, commitOid } of entries) {
      const idxEntry = currentIndex.get(relPath);
      if (idxEntry?.hasConflict) continue;
      let oldTree = preBatchTree.get(relPath);
      if (recover) {
        const headEntry = recoveredHead?.get(relPath);
        if (headEntry?.oid !== blobOid || headEntry.mode !== "100644") continue;
        if (idxEntry?.oid === blobOid && idxEntry.mode === "100644") continue;
        if (!commitOid || !OID_PATTERN.test(commitOid)) continue;
        const parent = await runHermeticGit({
          gitExecutable,
          cwd: storePath,
          workspace,
          args: ["show", "-s", "--format=%P", commitOid],
        });
        if (!parent.ok) return false;
        const parentOid = parent.stdout.trim();
        if (parentOid !== "") {
          if (!OID_PATTERN.test(parentOid)) return false;
          const parentTree = await readTreeEntries(
            storePath,
            parentOid,
            [relPath],
            gitExecutable,
            workspace,
          );
          if (parentTree === null) return false;
          oldTree = parentTree.get(relPath);
        }
      }
      // Only update `.git/index` if the path was untracked in both HEAD and index,
      // or matched pre-batch HEAD. Leave manually staged edits AND staged deletions
      // (present in pre-batch HEAD, absent from `.git/index`) intact (Fable Consultation #3).
      const untracked = idxEntry === undefined && oldTree === undefined;
      const cleanTracked =
        idxEntry !== undefined &&
        oldTree !== undefined &&
        idxEntry.oid === oldTree.oid &&
        idxEntry.mode === oldTree.mode;
      if (untracked || cleanTracked) {
        eligible.push({ relPath, blobOid });
      }
    }
    if (eligible.length === 0) return true;
    // HEAD can move while recovering the expected index pre-state.
    const latestHead = recover
      ? await readTreeEntries(
          storePath,
          "HEAD",
          eligible.map((entry) => entry.relPath),
          gitExecutable,
          workspace,
        )
      : null;
    if (recover && latestHead === null) return false;
    const infoLines: string[] = [];
    for (const { relPath, blobOid } of eligible) {
      const headEntry = latestHead?.get(relPath);
      if (
        !recover ||
        (headEntry?.oid === blobOid && headEntry.mode === "100644")
      ) {
        infoLines.push(`100644 blob ${blobOid}\t${relPath}\0`);
      }
    }
    if (infoLines.length === 0) return true;
    // Fail closed if `.git/index` changed or became locked since `ls-files`.
    const afterStamp = await statGitIndexStamp(storePath);
    if (afterStamp === null || afterStamp !== beforeStamp) return false;
    const updated = await runHermeticGit({
      gitExecutable,
      cwd: storePath,
      workspace,
      args: ["update-index", "-z", "--index-info"],
      stdin: Buffer.from(infoLines.join(""), "utf8"),
    });
    return updated.ok;
  };

  return {
    enqueueSave(input: EnqueueSaveInput): number {
      const conn = ensureOpen();
      validateRelPath(input.relPath);
      const flags = input.flags ? [...input.flags] : [];
      const commitMessage = formatSaveCommitMessage({
        writer: input.writer,
        id: input.id,
        project: input.project,
        status: input.status,
        flags,
      });
      const blobOid = computeGitBlobOid(
        input.fileBytes,
        input.objectFormat ?? "sha1",
      );
      const fileSha256 = sha256Bytes(input.fileBytes);
      const createdAt = Math.trunc(input.createdAtMs ?? Date.now());
      const res = conn
        .prepare(
          `INSERT INTO journal_entries
             (op, id, project, rel_path, writer, status, flags_json, blob_oid, file_sha256, commit_message, created_at, state)
           VALUES ('save', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
        )
        .run(
          input.id,
          input.project,
          input.relPath,
          input.writer,
          input.status,
          JSON.stringify(flags),
          blobOid,
          fileSha256,
          commitMessage,
          createdAt,
        );
      return Number(res.lastInsertRowid);
    },

    pendingCount(): number {
      const conn = ensureOpen();
      const row = conn
        .prepare(
          "SELECT COUNT(*) AS c FROM journal_entries WHERE state IN ('pending', 'prepared')",
        )
        .get() as { c: number };
      return row.c;
    },

    hasUncommittedPath(relPath: string): boolean {
      const conn = ensureOpen();
      const row = conn
        .prepare(
          "SELECT 1 AS hit FROM journal_entries WHERE rel_path = ? AND state IN ('pending', 'prepared') LIMIT 1",
        )
        .get(relPath);
      return row !== undefined;
    },

    listPending(limit = 500): JournalRow[] {
      const conn = ensureOpen();
      return conn
        .prepare(
          "SELECT * FROM journal_entries WHERE state IN ('pending', 'prepared') ORDER BY seq ASC LIMIT ?",
        )
        .all(limit) as unknown as JournalRow[];
    },

    async flush(options: JournalFlushOptions = {}): Promise<JournalFlushResult> {
      const conn = ensureOpen();
      const maxBatchSize = options.maxBatchSize ?? 100;
      const lockTimeoutMs = options.lockTimeoutMs ?? 5_000;
      const gitLock = await acquireSingletonLock(
        gitLockPath(storePath),
        lockTimeoutMs,
      );
      if (gitLock === null) {
        return {
          status: "deferred",
          committed: 0,
          alreadyCommitted: 0,
          externalSkipped: 0,
          remaining: this.pendingCount(),
          error: "Git flush lock busy",
        };
      }

      try {
        // Also retry any previously committed rows whose index_synced = 0.
        const unsynced = conn
          .prepare(
            "SELECT * FROM journal_entries WHERE state = 'committed' AND index_synced = 0 ORDER BY seq ASC",
          )
          .all() as unknown as JournalRow[];
        const activeCount = this.pendingCount();
        if (activeCount === 0 && unsynced.length === 0) {
          return {
            status: "empty",
            committed: 0,
            alreadyCommitted: 0,
            externalSkipped: 0,
            remaining: 0,
          };
        }

        if (await hasInProgressGitOperation(storePath)) {
          return {
            status: "deferred",
            committed: 0,
            alreadyCommitted: 0,
            externalSkipped: 0,
            remaining: activeCount,
            error: "Git operation in progress",
          };
        }

        return await withTempWorkspace(async (workspace) => {
          const headRes = await readHeadInfo(
            storePath,
            options.gitExecutable,
            workspace,
          );
          if (!headRes.ok) {
            return {
              status: headRes.missing ? "unavailable" : "failed",
              committed: 0,
              alreadyCommitted: 0,
              externalSkipped: 0,
              remaining: this.pendingCount(),
              error: headRes.error,
            };
          }
          const { head, objectFormat } = headRes;

          // Retry durable index sync for any already-committed rows.
          if (unsynced.length > 0) {
            const ok = await syncPathsToGitIndex(
              unsynced.map((r) => ({
                relPath: r.rel_path,
                blobOid: r.blob_oid,
                commitOid: r.commit_oid,
              })),
              head.headOid,
              options.gitExecutable,
              workspace,
              true,
            );
            if (ok) {
              const markSynced = conn.prepare(
                "UPDATE journal_entries SET index_synced = 1 WHERE seq = ?",
              );
              for (const row of unsynced) markSynced.run(row.seq);
            }
          }

          // Phase 0: recover any 'prepared' rows left by a prior crash after fast-import.
          let alreadyCommitted = 0;
          const preparedRows = conn
            .prepare(
              "SELECT * FROM journal_entries WHERE state = 'prepared' ORDER BY seq ASC",
            )
            .all() as unknown as JournalRow[];
          if (preparedRows.length > 0) {
            for (const row of preparedRows) {
              let landed = false;
              if (row.commit_oid !== null && head.headOid !== null) {
                const anc = await runHermeticGit({
                  gitExecutable: options.gitExecutable,
                  cwd: storePath,
                  workspace,
                  args: [
                    "merge-base",
                    "--is-ancestor",
                    row.commit_oid,
                    head.headOid,
                  ],
                });
                landed = anc.ok;
              }
              if (landed) {
                const synced = await syncPathsToGitIndex(
                  [
                    {
                      relPath: row.rel_path,
                      blobOid: row.blob_oid,
                      commitOid: row.commit_oid,
                    },
                  ],
                  head.headOid,
                  options.gitExecutable,
                  workspace,
                  true,
                );
                conn
                  .prepare(
                    "UPDATE journal_entries SET state = 'committed', index_synced = ? WHERE seq = ?",
                  )
                  .run(synced ? 1 : 0, row.seq);
                alreadyCommitted += 1;
              } else {
                conn
                  .prepare(
                    "UPDATE journal_entries SET state = 'pending', batch_id = NULL, commit_oid = NULL WHERE seq = ?",
                  )
                  .run(row.seq);
              }
            }
            await cleanupBatchRefs(storePath, options.gitExecutable, workspace);
          }

          const pendingRows = conn
            .prepare(
              "SELECT * FROM journal_entries WHERE state = 'pending' ORDER BY seq ASC LIMIT ?",
            )
            .all(maxBatchSize) as unknown as JournalRow[];
          if (pendingRows.length === 0) {
            return {
              status: "ok",
              committed: 0,
              alreadyCommitted,
              externalSkipped: 0,
              remaining: this.pendingCount(),
            };
          }

          // Check HEAD tree first so files already committed with matching blob OID
          // are never re-committed as duplicate empty commits.
          const headBlobs =
            head.headOid !== null
              ? await readTreeEntries(
                  storePath,
                  head.headOid,
                  pendingRows.map((r) => r.rel_path),
                  options.gitExecutable,
                  workspace,
                )
              : new Map<string, GitTreeEntry>();
          if (headBlobs === null) {
            return {
              status: "failed",
              committed: 0,
              alreadyCommitted,
              externalSkipped: 0,
              remaining: this.pendingCount(),
              error: "Failed to inspect HEAD tree",
            };
          }

          const ready: { readonly row: JournalRow; readonly bytes: Buffer }[] = [];
          let externalSkipped = 0;

          for (const row of pendingRows) {
            validateRelPath(row.rel_path);
            if (options.skipPaths?.has(row.rel_path)) {
              // Live in-flight write in this process; leave pending for next flush.
              continue;
            }
            const headEntry = headBlobs.get(row.rel_path);
            if (
              headEntry?.oid === row.blob_oid &&
              headEntry.mode === "100644"
            ) {
              conn
                .prepare(
                  "UPDATE journal_entries SET state = 'committed', index_synced = 1 WHERE seq = ?",
                )
                .run(row.seq);
              alreadyCommitted += 1;
              continue;
            }
            const fullPath = path.join(storePath, ...row.rel_path.split("/"));
            let bytes: Buffer;
            try {
              const st = await fs.lstat(fullPath);
              if (!st.isFile() || st.isSymbolicLink()) {
                throw new Error("not a regular file");
              }
              bytes = await fs.readFile(fullPath);
            } catch (readErr) {
              const code = (readErr as { code?: unknown } | null)?.code;
              // Never retire a staged save intent while another writer actively
              // holds the store write lock (sentinel heartbeat updates `.write.lock`
              // every 5 s; rename may still be in progress even beyond 10 s).
              if (code === "ENOENT") {
                const lockStat = await fs
                  .lstat(path.join(storePath, ".write.lock"))
                  .catch(() => null);
                const liveLock =
                  lockStat !== null &&
                  Date.now() - lockStat.mtimeMs < 15_000;
                if (liveLock) {
                  continue;
                }
              }
              conn
                .prepare(
                  "UPDATE journal_entries SET state = 'external_skipped', last_error = 'missing_or_unreadable' WHERE seq = ?",
                )
                .run(row.seq);
              externalSkipped += 1;
              continue;
            }
            const actualSha = sha256Bytes(bytes);
            const actualBlobOid = computeGitBlobOid(bytes, objectFormat);
            if (actualSha !== row.file_sha256 || actualBlobOid !== row.blob_oid) {
              conn
                .prepare(
                  "UPDATE journal_entries SET state = 'external_skipped', last_error = 'hash_mismatch' WHERE seq = ?",
                )
                .run(row.seq);
              externalSkipped += 1;
              continue;
            }
            ready.push({ row, bytes });
          }

          if (ready.length === 0) {
            return {
              status: "ok",
              committed: 0,
              alreadyCommitted,
              externalSkipped,
              remaining: this.pendingCount(),
            };
          }

          if (head.kind !== "symbolic" || head.refName === null) {
            return {
              status: "deferred",
              committed: 0,
              alreadyCommitted,
              externalSkipped,
              remaining: this.pendingCount(),
              error: "Detached HEAD",
            };
          }

          const batchId = crypto.randomUUID();
          const batchRef = `${BATCH_REF_PREFIX}${batchId}`;
          const marksFile = path.join(workspace.rootDir, "marks");
          const stream = buildFastImportStream(batchRef, head.headOid, ready);

          const fiRes = await runHermeticGit({
            gitExecutable: options.gitExecutable,
            cwd: storePath,
            workspace,
            args: [
              "fast-import",
              "--quiet",
              "--done",
              "--date-format=raw",
              `--export-marks=${marksFile}`,
            ],
            stdin: stream,
          });
          if (!fiRes.ok) {
            await cleanupBatchRefs(storePath, options.gitExecutable, workspace);
            const bump = conn.prepare(
              "UPDATE journal_entries SET attempts = attempts + 1, last_error = ? WHERE seq = ?",
            );
            const errMsg = fiRes.missing ? "git unavailable" : fiRes.error.message;
            for (const { row } of ready) bump.run(errMsg, row.seq);
            return {
              status: fiRes.missing ? "unavailable" : "failed",
              committed: 0,
              alreadyCommitted,
              externalSkipped,
              remaining: this.pendingCount(),
              error: errMsg,
            };
          }

          const marksRaw = await fs.readFile(marksFile, "utf8");
          const marks = parseMarksFile(marksRaw);
          const tipOid = marks.get(ready.length);
          if (tipOid === undefined) {
            await cleanupBatchRefs(storePath, options.gitExecutable, workspace);
            return {
              status: "failed",
              committed: 0,
              alreadyCommitted,
              externalSkipped,
              remaining: this.pendingCount(),
              error: "fast-import did not emit expected commit marks",
            };
          }

          // Phase 1: record prepared commit OIDs durably before atomic CAS ref update.
          conn.exec("BEGIN IMMEDIATE");
          try {
            const markPrepared = conn.prepare(
              "UPDATE journal_entries SET state = 'prepared', batch_id = ?, commit_oid = ?, attempts = attempts + 1 WHERE seq = ?",
            );
            for (let i = 0; i < ready.length; i += 1) {
              const oid = marks.get(i + 1);
              if (oid === undefined) {
                throw new Error("missing mark");
              }
              markPrepared.run(batchId, oid, ready[i]!.row.seq);
            }
            conn.exec("COMMIT");
          } catch (error) {
            conn.exec("ROLLBACK");
            await cleanupBatchRefs(storePath, options.gitExecutable, workspace);
            throw error;
          }

          // Phase 2: atomic CAS on target branch + delete temp batch ref in one transaction.
          const zeroOid = "0".repeat(objectFormat === "sha256" ? 64 : 40);
          const expectedOld = head.headOid ?? zeroOid;
          const casInput = `update ${head.refName} ${tipOid} ${expectedOld}\ndelete ${batchRef}\n`;
          const casRes = await runHermeticGit({
            gitExecutable: options.gitExecutable,
            cwd: storePath,
            workspace,
            args: ["update-ref", "--stdin"],
            stdin: casInput,
          });
          if (!casRes.ok) {
            await cleanupBatchRefs(storePath, options.gitExecutable, workspace);
            conn.exec("BEGIN IMMEDIATE");
            try {
              const reset = conn.prepare(
                "UPDATE journal_entries SET state = 'pending', batch_id = NULL, commit_oid = NULL, last_error = 'cas_retry' WHERE seq = ?",
              );
              for (const { row } of ready) reset.run(row.seq);
              conn.exec("COMMIT");
            } catch (error) {
              conn.exec("ROLLBACK");
              throw error;
            }
            return {
              status: "deferred",
              committed: 0,
              alreadyCommitted,
              externalSkipped,
              remaining: this.pendingCount(),
              error: "HEAD moved concurrently; deferred for next flush",
            };
          }

          // Phase 3: sync ONLY batch paths to `.git/index` without touching user staged edits.
          const indexSynced = await syncPathsToGitIndex(
            ready.map(({ row }) => ({
              relPath: row.rel_path,
              blobOid: row.blob_oid,
            })),
            head.headOid,
            options.gitExecutable,
            workspace,
          );

          conn.exec("BEGIN IMMEDIATE");
          try {
            const markCommitted = conn.prepare(
              "UPDATE journal_entries SET state = 'committed', index_synced = ?, last_error = NULL WHERE seq = ?",
            );
            for (const { row } of ready) {
              markCommitted.run(indexSynced ? 1 : 0, row.seq);
            }
            conn.exec("COMMIT");
          } catch (error) {
            conn.exec("ROLLBACK");
            throw error;
          }

          return {
            status: "ok",
            committed: ready.length,
            alreadyCommitted,
            externalSkipped,
            remaining: this.pendingCount(),
            tipOid,
          };
        });
      } finally {
        gitLock.release();
      }
    },

    close(): void {
      if (closed) return;
      closed = true;
      try {
        db.close();
      } catch {
        // Ignore close errors.
      }
    },
  };
}
