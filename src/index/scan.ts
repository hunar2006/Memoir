import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import type { StoreGit } from "../git/client.js";
import { GIT_FAILURE_REASONS, type CatchupEntry } from "../git/types.js";
import { adoptMemoryFrontmatter, parseMemory } from "../store/format.js";
import {
  projectsDir,
  validateId,
  validateSlug,
  writeFileAtomic,
} from "../store/index.js";
import { INDEX_ERROR_CODES, IndexError } from "./errors.js";
import { sha256Bytes } from "./hash.js";
import {
  INDEX_SKIP_REASON_CODES,
  emitSkipLog,
  type SkipLogDetails,
} from "./log.js";
import { memoryRelativePath } from "./paths.js";
import type { ScanSafety } from "./safety.js";
import {
  bigIntStatMtimeMs,
  checkMemoryCandidate,
  getOsCode,
  invalidRecord,
  processCompactWorkItemsAsync,
  readVerifiedFileInProject,
  sameFileIdentity,
  sameFileVersion,
  setFallbackMemoryParser,
  type CompactProjectRef,
  type CompactScanItem,
  type ExistingRowMeta,
  type MemoryCandidate,
  type MemorySkip,
  type ScanWorkOutcome,
  type ScannedMemoryRecord,
} from "./scan-core.js";
import type { IndexLogger } from "./types.js";

export {
  checkMemoryCandidate,
  getOsCode,
  sameFileIdentity,
  type ExistingRowMeta,
  type ScannedMemoryRecord,
} from "./scan-core.js";

// Main-thread scan path already loads format.ts for adoption; wire fallback parser.
setFallbackMemoryParser(parseMemory);

export interface GitScanContext {
  readonly storePath: string;
  readonly git: StoreGit;
  readonly externalPaths: ReadonlySet<string>;
  /** Optional single-pass HEAD blob map from `git ls-tree` (avoids double disk reads on rebuild). */
  readonly headBlobs?: ReadonlyMap<
    string,
    { readonly mode: string; readonly oid: string }
  >;
  readonly headObjectFormat?: "sha1" | "sha256";
  readonly pendingJournalHashes: ReadonlyMap<string, ReadonlySet<string>>;
}

export interface StoreScanResult {
  readonly recordsToUpsert: ScannedMemoryRecord[];
  readonly keptPaths: Set<string>;
  readonly skipped: number;
}

export function isPathStrictlyInside(
  childRealPath: string,
  rootRealPath: string,
): boolean {
  const rel = path.relative(rootRealPath, childRealPath);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export function isDirectChildInside(
  childRealPath: string,
  parentRealPath: string,
): boolean {
  return (
    isPathStrictlyInside(childRealPath, parentRealPath) &&
    path.dirname(childRealPath) === parentRealPath
  );
}

type VerifiedDirResult =
  | { readonly ok: true; readonly realPath: string }
  | {
      readonly ok: false;
      readonly reason:
        | "missing"
        | "symlink"
        | "not_a_directory"
        | "read_failed";
    };

async function verifyDirectChildDirectory(
  dirPath: string,
  expectedParentRealPath: string,
): Promise<VerifiedDirResult> {
  try {
    const before = await fs.lstat(dirPath, { bigint: true });
    if (before.isSymbolicLink()) return { ok: false, reason: "symlink" };
    if (!before.isDirectory()) return { ok: false, reason: "not_a_directory" };

    const realPath = await fs.realpath(dirPath);
    const after = await fs.lstat(realPath, { bigint: true });
    if (
      !isDirectChildInside(realPath, expectedParentRealPath) ||
      path.basename(realPath) !== path.basename(dirPath) ||
      !after.isDirectory() ||
      !sameFileIdentity(before, after)
    ) {
      return { ok: false, reason: "symlink" };
    }
    return { ok: true, realPath };
  } catch (error) {
    return {
      ok: false,
      reason: getOsCode(error) === "ENOENT" ? "missing" : "read_failed",
    };
  }
}

type DirectoryListing =
  | {
      readonly ok: true;
      readonly realPath: string;
      readonly names: ReadonlySet<string>;
    }
  | Extract<VerifiedDirResult, { ok: false }>;

async function listVerifiedDirectory(
  dir: string,
  parent: string,
): Promise<DirectoryListing> {
  const verified = await verifyDirectChildDirectory(dir, parent);
  if (!verified.ok) return verified;
  try {
    const entries = await fs.readdir(verified.realPath);
    return { ...verified, names: new Set(entries.sort()) };
  } catch (error) {
    return {
      ok: false,
      reason: getOsCode(error) === "ENOENT" ? "missing" : "read_failed",
    };
  }
}

export async function listProjectsForIndex(
  storePath: string,
): Promise<DirectoryListing> {
  const realStore = await fs.realpath(storePath);
  return listVerifiedDirectory(projectsDir(realStore), realStore);
}

function listProjectFiles(
  projects: Extract<DirectoryListing, { ok: true }>,
  project: string,
): Promise<DirectoryListing> {
  return listVerifiedDirectory(
    path.join(projects.realPath, project),
    projects.realPath,
  );
}

export async function readMemoryCandidate(
  projects: Extract<DirectoryListing, { ok: true }>,
  project: string,
  id: string,
  listedFiles?: Extract<DirectoryListing, { ok: true }>,
): Promise<MemoryCandidate | MemorySkip> {
  const invalid = validateSlug(project) ?? validateId(id);
  if (invalid !== null) {
    return {
      ok: false,
      errorCode: INDEX_ERROR_CODES.INVALID_RECORD,
      skip: { code: invalid.code, field: invalid.field },
    };
  }

  const filename = `${id}.md`;
  if (!projects.names.has(project)) {
    return {
      ok: false,
      errorCode: INDEX_ERROR_CODES.INDEX_FAILED,
      skip: { code: INDEX_SKIP_REASON_CODES.FILE_READ_FAILED },
    };
  }
  const files = listedFiles ?? (await listProjectFiles(projects, project));
  if (!files.ok || !files.names.has(filename)) {
    return {
      ok: false,
      errorCode: INDEX_ERROR_CODES.INDEX_FAILED,
      skip: {
        code:
          !files.ok && files.reason === "symlink"
            ? INDEX_SKIP_REASON_CODES.SYMLINK_SKIPPED
            : INDEX_SKIP_REASON_CODES.FILE_READ_FAILED,
      },
    };
  }

  const read = await readVerifiedFileInProject(
    path.join(files.realPath, filename),
    files.realPath,
  );
  if (!read.ok) {
    const code =
      read.reason === "symlink"
        ? INDEX_SKIP_REASON_CODES.SYMLINK_SKIPPED
        : read.reason === "not_a_file"
          ? INDEX_SKIP_REASON_CODES.NOT_A_FILE
          : read.reason === "changed"
            ? INDEX_SKIP_REASON_CODES.FILE_CHANGED
            : INDEX_SKIP_REASON_CODES.FILE_READ_FAILED;
    return {
      ok: false,
      errorCode: INDEX_ERROR_CODES.INDEX_FAILED,
      skip: { code },
    };
  }
  return {
    ...read,
    filename: path.join(files.realPath, filename),
    realProjectPath: files.realPath,
    projectsPath: projects.realPath,
    relativePath: memoryRelativePath(project, id),
    id,
    project,
    hash: sha256Bytes(read.rawBytes),
    mtime: bigIntStatMtimeMs(read.stat),
  };
}

async function adoptCandidate(
  candidate: MemoryCandidate,
  text: string,
  record: ScannedMemoryRecord,
  assertWriteLock: () => Promise<void>,
): Promise<ScannedMemoryRecord | MemorySkip | null> {
  const bytes = adoptMemoryFrontmatter(
    candidate.rawBytes,
    text,
    record.status,
    record.flags,
  );
  if (bytes === null) return null;
  const changed = new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
  try {
    await assertWriteLock();
    const dir = await verifyDirectChildDirectory(
      candidate.realProjectPath,
      candidate.projectsPath,
    );
    if (!dir.ok || dir.realPath !== candidate.realProjectPath) throw changed;
    await writeFileAtomic(candidate.filename, bytes, {
      replacing: true,
      beforeRename: async () => {
        await assertWriteLock();
        const current = await readVerifiedFileInProject(
          candidate.filename,
          candidate.realProjectPath,
        );
        // shortcut: Node has no conditional rename, so a non-cooperating edit can still race this check.
        if (
          !current.ok ||
          !sameFileVersion(candidate.stat, current.stat) ||
          !candidate.rawBytes.equals(current.rawBytes)
        )
          throw changed;
      },
    });
  } catch (error) {
    return invalidRecord({
      code:
        error === changed
          ? INDEX_SKIP_REASON_CODES.FILE_CHANGED
          : INDEX_SKIP_REASON_CODES.ADOPTION_FAILED,
    });
  }
  const written = await readVerifiedFileInProject(
    candidate.filename,
    candidate.realProjectPath,
  );
  if (!written.ok || !written.rawBytes.equals(bytes)) {
    return invalidRecord({ code: INDEX_SKIP_REASON_CODES.FILE_CHANGED });
  }
  return {
    ...record,
    mtime: bigIntStatMtimeMs(written.stat),
    hash: sha256Bytes(written.rawBytes),
  };
}

async function commitAdoptedMemory(
  gitScan: GitScanContext,
  record: ScannedMemoryRecord,
  relativePath: string,
  assertWriteLock: () => Promise<void>,
): Promise<void> {
  try {
    const result = await gitScan.git.commitAdopt(gitScan.storePath, {
      filePath: relativePath,
      id: record.id,
      project: record.project,
      status: record.status,
      beforeCommit: assertWriteLock,
    });
    if (result.status === "failed") {
      if (result.error.reason === GIT_FAILURE_REASONS.OUTCOME_INDETERMINATE) {
        process.stderr.write(
          `[memoir] id=${record.id} GIT_OUTCOME_INDETERMINATE: commit outcome is unknown\n`,
        );
      }
      process.stderr.write(`[memoir] id=${record.id} GIT_FAILED\n`);
    } else if (
      result.status === "committed" &&
      result.indexSyncError !== undefined
    ) {
      process.stderr.write(`[memoir] id=${record.id} GIT_INDEX_SYNC_FAILED\n`);
    }
  } catch {
    process.stderr.write(`[memoir] id=${record.id} GIT_FAILED\n`);
  }
}

export async function selectCatchupEntries(
  storePath: string,
  untrackedPaths: readonly string[],
  existingByPath: ReadonlyMap<string, ExistingRowMeta>,
): Promise<CatchupEntry[]> {
  const projects = await listProjectsForIndex(storePath);
  if (!projects.ok) {
    return [];
  }

  const filesByProject = new Map<
    string,
    Extract<DirectoryListing, { ok: true }> | null
  >();
  const entries: CatchupEntry[] = [];

  for (const relPath of untrackedPaths) {
    const row = existingByPath.get(relPath);
    if (!row) continue;

    const parts = relPath.split("/");
    if (
      parts.length !== 3 ||
      parts[0] !== "projects" ||
      !parts[2]?.endsWith(".md")
    ) {
      continue;
    }
    const project = parts[1]!;
    const id = parts[2].slice(0, -3);
    if (id !== row.id) continue;

    let files = filesByProject.get(project);
    if (files === undefined) {
      const listed = await listProjectFiles(projects, project);
      files = listed.ok ? listed : null;
      filesByProject.set(project, files);
    }
    if (!files) continue;

    const candidate = await readMemoryCandidate(projects, project, id, files);
    if (!candidate.ok || candidate.hash !== row.hash) {
      continue;
    }

    entries.push({ filePath: relPath, writer: row.writer });
  }

  return entries;
}

const WORKER_SCAN_THRESHOLD = 200;
const IN_PROCESS_SCAN_CONCURRENCY = 24;
const WORKER_PAYLOAD_DECODER = new TextDecoder("utf-8");

async function resolveCompiledWorkerUrl(): Promise<URL | null> {
  if (!import.meta.url.endsWith(".js")) return null;
  const url = new URL("./scan-worker.js", import.meta.url);
  try {
    await fs.access(url);
    return url;
  } catch {
    return null;
  }
}

async function runWorkerPoolScan(
  workerUrl: URL,
  projectsPath: string,
  projectRefs: readonly CompactProjectRef[],
  items: readonly CompactScanItem[],
  safety: ScanSafety,
  hasExistingByPath: boolean,
  hasGitScan: boolean,
  hasAssertWriteLock: boolean,
): Promise<ScanWorkOutcome[]> {
  const parallelism =
    typeof os.availableParallelism === "function"
      ? os.availableParallelism()
      : os.cpus().length;
  const workerCount = Math.min(
    12,
    Math.max(2, Math.floor(parallelism / 2)),
    Math.ceil(items.length / 200),
  );
  const chunkSize = Math.ceil(items.length / workerCount);
  const chunks: CompactScanItem[][] = [];
  for (let start = 0; start < items.length; start += chunkSize) {
    chunks.push(items.slice(start, start + chunkSize));
  }

  const workerExecArgv = process.execArgv.filter(
    (arg, idx, arr) =>
      !arg.startsWith("--input-type") && arr[idx - 1] !== "--input-type",
  );
  const workers: Worker[] = [];
  try {
    const chunkResults = await Promise.all(
      chunks.map(
        (chunk) =>
          new Promise<ScanWorkOutcome[]>((resolve, reject) => {
            const worker = new Worker(workerUrl, {
              execArgv: workerExecArgv,
              workerData: {
                projectsPath,
                projectRefs,
                items: chunk,
                safety,
                hasExistingByPath,
                hasGitScan,
                hasAssertWriteLock,
              },
            });
            workers.push(worker);
            let settled = false;
            worker.once("message", (msg: unknown) => {
              if (settled) return;
              settled = true;
              if (msg instanceof Uint8Array) {
                try {
                  resolve(
                    JSON.parse(
                      WORKER_PAYLOAD_DECODER.decode(msg),
                    ) as ScanWorkOutcome[],
                  );
                } catch {
                  reject(new IndexError(INDEX_ERROR_CODES.INDEX_FAILED));
                }
                return;
              }
              reject(new IndexError(INDEX_ERROR_CODES.INDEX_FAILED));
            });
            worker.once("error", () => {
              if (settled) return;
              settled = true;
              reject(new IndexError(INDEX_ERROR_CODES.INDEX_FAILED));
            });
            worker.once("exit", () => {
              if (settled) return;
              settled = true;
              reject(new IndexError(INDEX_ERROR_CODES.INDEX_FAILED));
            });
          }),
      ),
    );
    return chunkResults.flat();
  } finally {
    await Promise.all(workers.map((w) => w.terminate().catch(() => {})));
  }
}

export async function scanStoreForIndex(
  storePath: string,
  existingByPath: ReadonlyMap<string, ExistingRowMeta> | null,
  safety: ScanSafety,
  logger: IndexLogger,
  assertWriteLock?: () => Promise<void>,
  gitScan?: GitScanContext,
): Promise<StoreScanResult> {
  const recordsToUpsert: ScannedMemoryRecord[] = [];
  const keptPaths = new Set<string>();
  const seenIds = new Set<string>();
  let skipped = 0;
  const skip = (relativePath: string, details: SkipLogDetails): void => {
    emitSkipLog(logger, relativePath, details);
    skipped += 1;
  };

  const projects = await listProjectsForIndex(storePath);
  if (!projects.ok) {
    if (projects.reason === "read_failed")
      throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
    if (projects.reason !== "missing") {
      skip("projects", {
        code:
          projects.reason === "symlink"
            ? INDEX_SKIP_REASON_CODES.SYMLINK_SKIPPED
            : INDEX_SKIP_REASON_CODES.NOT_A_DIRECTORY,
      });
    }
    return { recordsToUpsert, keptPaths, skipped };
  }

  type ProjectFilesEntry = {
    readonly project: string;
    readonly files: Extract<DirectoryListing, { ok: true }>;
    readonly startIndex: number;
    readonly count: number;
  };
  type DirEvent =
    | {
        readonly kind: "dir_skip";
        readonly relPath: string;
        readonly skip: SkipLogDetails;
      }
    | { readonly kind: "project"; readonly entry: ProjectFilesEntry };

  const dirEvents: DirEvent[] = [];
  const projectRefs: CompactProjectRef[] = [];
  const workItems: CompactScanItem[] = [];

  for (const project of projects.names) {
    if (validateSlug(project) !== null) continue;
    const files = await listProjectFiles(projects, project);
    if (!files.ok) {
      if (files.reason === "symlink" || files.reason === "read_failed") {
        dirEvents.push({
          kind: "dir_skip",
          relPath: path.posix.join("projects", project),
          skip: {
            code:
              files.reason === "symlink"
                ? INDEX_SKIP_REASON_CODES.SYMLINK_SKIPPED
                : INDEX_SKIP_REASON_CODES.FILE_READ_FAILED,
          },
        });
      }
      continue;
    }

    const projectIndex = projectRefs.length;
    projectRefs.push({ project, realProjectPath: files.realPath });
    const startIndex = workItems.length;
    for (const filename of files.names) {
      if (!filename.endsWith(".md")) continue;
      const relativePath = `projects/${project}/${filename}`;
      let gitExternal = false;
      let expectedHeadOid: string | undefined;
      let headObjectFormat: "sha1" | "sha256" | undefined;
      const pendingHashes = gitScan?.pendingJournalHashes.get(relativePath);
      if (gitScan) {
        if (gitScan.headBlobs !== undefined) {
          const headEntry = gitScan.headBlobs.get(relativePath);
          if (headEntry === undefined || headEntry.mode !== "100644") {
            gitExternal = true;
          } else {
            expectedHeadOid = headEntry.oid;
            headObjectFormat = gitScan.headObjectFormat ?? "sha1";
          }
        } else {
          gitExternal = gitScan.externalPaths.has(relativePath);
        }
      }
      workItems.push({
        projectIndex,
        filename,
        existing: existingByPath?.get(relativePath) ?? null,
        gitExternal,
        ...(pendingHashes !== undefined
          ? { pendingJournalHashes: [...pendingHashes] }
          : {}),
        ...(expectedHeadOid !== undefined
          ? { expectedHeadOid, headObjectFormat }
          : {}),
      });
    }
    dirEvents.push({
      kind: "project",
      entry: {
        project,
        files,
        startIndex,
        count: workItems.length - startIndex,
      },
    });
  }

  const hasExistingByPath = existingByPath !== null;
  const hasGitScan = gitScan !== undefined;
  const hasAssertWriteLock = assertWriteLock !== undefined;

  let outcomes: ScanWorkOutcome[];
  const workerUrl =
    workItems.length >= WORKER_SCAN_THRESHOLD &&
    process.env.MEMOIR_SCAN_WORKERS !== "0"
      ? await resolveCompiledWorkerUrl()
      : null;

  if (workerUrl !== null) {
    outcomes = await runWorkerPoolScan(
      workerUrl,
      projects.realPath,
      projectRefs,
      workItems,
      safety,
      hasExistingByPath,
      hasGitScan,
      hasAssertWriteLock,
    );
  } else {
    outcomes = await processCompactWorkItemsAsync(
      projects.realPath,
      projectRefs,
      workItems,
      safety,
      hasExistingByPath,
      hasGitScan,
      hasAssertWriteLock,
      IN_PROCESS_SCAN_CONCURRENCY,
    );
  }

  // Fold outcomes in exact sorted (project, filename) order for deterministic
  // duplicate detection, skip logs, and adoption commits.
  for (const event of dirEvents) {
    if (event.kind === "dir_skip") {
      skip(event.relPath, event.skip);
      continue;
    }
    const { startIndex, count, files } = event.entry;
    for (let offset = 0; offset < count; offset += 1) {
      const outcome = outcomes[startIndex + offset]!;
      if (outcome.kind === "skip") {
        skip(outcome.relativePath, outcome.skip);
        continue;
      }
      if (outcome.kind === "needs_adopt") {
        const candidate = await readMemoryCandidate(
          projects,
          outcome.project,
          outcome.id,
          files,
        );
        if (!candidate.ok) {
          skip(outcome.relativePath, candidate.skip);
          continue;
        }
        if (candidate.hash !== outcome.hash) {
          skip(outcome.relativePath, {
            code: INDEX_SKIP_REASON_CODES.FILE_CHANGED,
          });
          continue;
        }
        const checked = checkMemoryCandidate(candidate, safety);
        if (!checked.ok) {
          skip(candidate.relativePath, checked.skip);
          continue;
        }
        if (seenIds.has(outcome.id)) {
          skip(outcome.relativePath, {
            code: INDEX_SKIP_REASON_CODES.DUPLICATE_ID,
            field: "id",
          });
          continue;
        }
        let record: ScannedMemoryRecord | MemorySkip = {
          ...checked.record,
          writer: "external",
        };
        if (assertWriteLock) {
          const adopted = await adoptCandidate(
            candidate,
            checked.text,
            record,
            assertWriteLock,
          );
          if (adopted) {
            record = adopted;
            if (gitScan && !("skip" in record)) {
              await commitAdoptedMemory(
                gitScan,
                record,
                candidate.relativePath,
                assertWriteLock,
              );
            }
          } else {
            emitSkipLog(logger, candidate.relativePath, {
              code: INDEX_SKIP_REASON_CODES.ADOPTION_UNSUPPORTED,
            });
          }
        }
        if ("skip" in record) {
          skip(candidate.relativePath, record.skip);
          continue;
        }
        recordsToUpsert.push(record);
        seenIds.add(outcome.id);
        continue;
      }
      if (seenIds.has(outcome.id)) {
        skip(outcome.relativePath, {
          code: INDEX_SKIP_REASON_CODES.DUPLICATE_ID,
          field: "id",
        });
        continue;
      }
      if (outcome.kind === "unchanged") {
        keptPaths.add(outcome.relativePath);
        seenIds.add(outcome.id);
        continue;
      }
      recordsToUpsert.push(outcome.record);
      seenIds.add(outcome.id);
    }
  }

  return { recordsToUpsert, keptPaths, skipped };
}
