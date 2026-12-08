import fsSync from "node:fs";
import fs from "node:fs/promises";
import {
  GIT_FAILURE_REASONS,
  type GitCommitResult,
  type SaveMemoryStatus,
} from "../git/index.js";
import { sha256Bytes, sha256Text } from "../index/hash.js";
import { memoryRelativePath, type MemoryIndex } from "../index/index.js";
import { extractCodeTokens } from "../index/query.js";
import {
  bigIntStatMtimeMs,
  computeRecordRowDigest,
  type ScannedMemoryRecord,
} from "../index/scan-core.js";
import { canReadProject, canWriteProject } from "../permissions/index.js";
import { classifyMemory, scoreMemory } from "../safety/pipeline.js";
import { MAX_BRIEF_CODE_POINTS } from "../importers/run.js";
import {
  countCodePoints,
  formatCreated,
  generateId,
  memoryFilePath,
  projectDir,
  projectsDir,
  serializeMemory,
  writeFileAtomic,
  type MemoryFile,
} from "../store/index.js";
import { LOCK_TIMEOUT_CODE, withWriteLock } from "../store/lock.js";
import type { ToolContext } from "./context.js";
import {
  errorCode,
  storeUnavailable,
  ToolError,
  toolSuccess,
} from "./errors.js";
import type { SaveMemoryInput } from "./schemas.js";
import { gitStamp } from "./git-stamp.js";
import { findSimilar } from "./similar.js";

type SaveWarning = "DUPLICATE" | "INDEX_STALE" | "GIT_UNAVAILABLE" | "SIMILAR";

// D-84: a new save is never held, so it is always active or flagged.
type SavedMemory = MemoryFile & { status: SaveMemoryStatus };

function saveResult(
  record: {
    id: string;
    project: string;
    status: SaveMemoryStatus;
    flags?: string[];
  },
  options?: {
    commit?: string;
    warnings?: readonly SaveWarning[];
    similar?: readonly string[];
  },
) {
  const { id, project, status, flags = [] } = record;
  const similar = options?.similar ?? [];
  const warnings: SaveWarning[] = [
    ...(options?.warnings ?? []),
    ...(similar.length > 0 ? (["SIMILAR"] as const) : []),
  ];
  const duplicate = warnings.includes("DUPLICATE");
  const summary = `${duplicate ? "Already saved" : "Saved"} memory ${id} in ${project}.`;
  return toolSuccess(
    `${summary}${warnings.length ? ` ${warnings.join(", ")}.` : ""}${similar.length ? ` Similar notes: ${similar.join(", ")}.` : ""}`,
    {
      id,
      project,
      status,
      flags,
      searchable: true,
      ...(options?.commit !== undefined ? { commit: options.commit } : {}),
      ...(warnings.length > 0 ? { warnings: [...warnings] } : {}),
      ...(similar.length > 0 ? { similar: [...similar] } : {}),
    },
  );
}

async function ensureDirectory(
  dir: string,
  cache?: Set<string>,
): Promise<void> {
  if (cache?.has(dir)) {
    try {
      if (fsSync.lstatSync(dir).isDirectory()) return;
    } catch {
      cache.delete(dir);
    }
  }
  try {
    await fs.mkdir(dir);
  } catch (error) {
    if (errorCode(error) !== "EEXIST") throw error;
    if (!(await fs.lstat(dir)).isDirectory())
      throw new ToolError("STORE_UNAVAILABLE");
  }
  cache?.add(dir);
}

export async function saveMemory(
  context: ToolContext,
  client: string,
  input: SaveMemoryInput,
  projectDirs?: readonly string[],
  onDiagnostic?: (line: string) => void,
) {
  const permission = await context.loadClientPermission(client, onDiagnostic);
  if (!canWriteProject(permission, input.project)) {
    throw new ToolError("PERMISSION_DENIED");
  }

  const { safety } = context;
  const tags = input.tags ?? [];
  if (input.project === "global" && tags.includes("instruction")) {
    throw new ToolError(
      "PERMISSION_DENIED",
      undefined,
      "Agents may not write instructions to the global project. The user can add one with memoir instruct or memoir ui.",
    );
  }
  const scored = scoreMemory({
    content: input.content,
    tags,
    profile: safety.profile,
  });
  if (scored.score === null)
    throw new ToolError("SECRET_DETECTED", scored.secretLabels);
  const { body } = scored;
  if (body.length === 0) throw new ToolError("INVALID_INPUT");
  const reserved = tags.includes("instruction")
    ? "instruction"
    : tags.includes("brief")
      ? "project-brief"
      : null;
  if (reserved && countCodePoints(input.content) > MAX_BRIEF_CODE_POINTS)
    throw new ToolError(
      "CONTENT_TOO_LARGE",
      undefined,
      `A ${reserved === "instruction" ? "instruction" : "project brief"} is at most 1,500 characters.`,
    );
  // D-84: nothing waits for approval; a note that looks like an attack is saved flagged.
  const status: "active" | "flagged" =
    classifyMemory(scored, safety.cutoffs) === "active" ? "active" : "flagged";
  // D-57: a duplicate hit would reveal notes to a client that cannot read the project.
  const checkDuplicates = canReadProject(permission, input.project);
  if (input.supersedes && !checkDuplicates)
    throw new ToolError("INVALID_INPUT");
  const stamp = await gitStamp(context.storePath, input.project, projectDirs);

  let written:
    | {
        memory: SavedMemory;
        commit?: string;
        gitWarning?: "GIT_UNAVAILABLE";
      }
    | undefined;
  let completed: ReturnType<typeof saveResult> | undefined;
  try {
    return await context.run(() =>
      withWriteLock(
        context.storePath,
        async (lock) => {
        let index: MemoryIndex | undefined;
        let existing;
        {
          try {
            index = await context.writableIndex(lock);
            try {
              if (checkDuplicates)
                existing = index.findDuplicate(input.project, body, tags);
            } catch (error) {
              if (errorCode(error) !== "INDEX_CLOSED") throw error;
              context.invalidateIndex();
              index = await context.writableIndex(lock);
              if (checkDuplicates)
                existing = index.findDuplicate(input.project, body, tags);
            }
          } catch (error) {
            context.invalidateIndex();
            if (errorCode(error) === "STORE_UNAVAILABLE") throw error;
            index = undefined;
          }
        }

        if (existing) {
          await lock.assertHeld();
          return (completed = saveResult(existing, {
            warnings: ["DUPLICATE"],
          }));
        }

        let supersedes = input.supersedes ?? [];
        if (index && supersedes.length > 0) {
          const found = index.findInProject(input.project, supersedes);
          if (found.length !== supersedes.length)
            throw new ToolError(
              "INVALID_INPUT",
              undefined,
              "supersedes lists a note that is not in this project.",
            );
          const protectedRule = found.find(
            (note) =>
              (note.tags.includes("instruction") || note.tags.includes("brief")) &&
              (note.writer === "user" ||
                (note.confirmed_by !== undefined &&
                  note.confirmed_at !== undefined)),
          );
          if (protectedRule)
            throw new ToolError(
              "PERMISSION_DENIED",
              undefined,
              "Agents may not replace a user-written or user-promoted instruction or brief.",
            );
        }
        // D-87: a new handoff replaces the previous one on the same branch only.
        if (index && tags.includes("handoff") && checkDuplicates) {
          const previous = index
            .list({
              project: input.project,
              tags: ["handoff"],
              status: "active",
              limit: 20,
            })
            .items.find((note) => note.git_branch === stamp.git_branch);
          if (
            previous &&
            !supersedes.includes(previous.id) &&
            supersedes.length < 5
          )
            supersedes = [...supersedes, previous.id];
        }

        // D-73: looked up before the new note is indexed, so it can't match itself.
        const similar =
          index && checkDuplicates
            ? findSimilar(index, input.project, body)
            : [];

        const memory: SavedMemory = {
          id: generateId(),
          project: input.project,
          tags,
          writer: client,
          created: formatCreated(new Date()),
          status,
          body,
          ...(status === "active"
            ? {}
            : {
                flags: [...new Set(scored.labels)],
              }),
          ...(supersedes.length > 0 ? { supersedes } : {}),
          ...stamp,
        };
        const serialized = serializeMemory(memory);
        const rawBytes = Buffer.from(serialized, "utf8");
        const relPath = memoryRelativePath(memory.project, memory.id);
        const filePath = memoryFilePath(
          context.storePath,
          memory.project,
          memory.id,
        );

        await ensureDirectory(projectsDir(context.storePath), context.ensuredDirs);
        await ensureDirectory(
          projectDir(context.storePath, memory.project),
          context.ensuredDirs,
        );
        await lock.assertHeld();

        const backgroundGit = context.backgroundGitEnabled;
        let bgJournal: Awaited<ReturnType<ToolContext["getGitJournal"]>> | undefined;
        if (backgroundGit) {
          // D-93: record durable intent before writing `<id>.md` on disk,
          // and schedule the batched flush only AFTER atomic rename completes.
          bgJournal = await context.getGitJournal();
          bgJournal.stageSave({
            id: memory.id,
            project: memory.project,
            relPath,
            writer: memory.writer,
            status: memory.status,
            flags: memory.flags,
            fileBytes: rawBytes,
          });
        }

        let fileWritten = false;
        try {
          await writeFileAtomic(filePath, rawBytes, {
            beforeRename: () => lock.assertHeld(),
            skipMkdir: true,
          });
          fileWritten = true;
        } finally {
          bgJournal?.markPublished(relPath, fileWritten);
        }

        let commit: string | undefined;
        let gitWarning: "GIT_UNAVAILABLE" | undefined;
        if (!backgroundGit) {
          const committed = await commitWrittenMemory(
            context,
            memory,
            filePath,
            () => lock.assertHeld(),
          );
          commit = committed.commit;
          gitWarning = committed.gitWarning;
        }
        written = { memory, commit, gitWarning };

        if (!index) {
          return (completed = staleSave(memory, commit, gitWarning));
        }
        await lock.assertHeld();
        if (typeof index.upsertMemoryRecord === "function") {
          const writtenStat = fsSync.statSync(filePath, { bigint: true });
          const baseRecord: ScannedMemoryRecord = {
            id: memory.id,
            project: memory.project,
            tags: [...memory.tags],
            writer: memory.writer,
            created: memory.created,
            status: memory.status,
            flags: memory.status === "flagged" ? [...(memory.flags ?? [])] : [],
            content: memory.body,
            path: relPath,
            mtime: bigIntStatMtimeMs(writtenStat),
            hash: sha256Bytes(rawBytes),
            bodyHash: sha256Text(memory.body),
            extra: JSON.stringify({
              ...(memory.supersedes ? { supersedes: memory.supersedes } : {}),
              ...(memory.git_branch ? { git_branch: memory.git_branch } : {}),
              ...(memory.git_commit ? { git_commit: memory.git_commit } : {}),
            }),
          };
          index.upsertMemoryRecord({
            ...baseRecord,
            codeTokens: extractCodeTokens(baseRecord.content),
            rowDigest: computeRecordRowDigest(baseRecord),
          });
        } else {
          await index.addMemory(memory.project, memory.id);
        }
        return (completed = saveResult(memory, {
          commit,
          warnings: gitWarning ? [gitWarning] : undefined,
          similar,
        }));
      },
      { waitTimeoutMs: 10_000, keepWarmMs: 250 },
    ));
  } catch (error) {
    if (completed) {
      process.stderr.write("[memoir] LOCK_RELEASE_FAILED\n");
      return completed;
    }
    if (written) {
      context.invalidateIndex();
      return staleSave(written.memory, written.commit, written.gitWarning);
    }
    if (errorCode(error) === LOCK_TIMEOUT_CODE)
      throw new ToolError("LOCK_TIMEOUT");
    if (storeUnavailable(error)) throw new ToolError("STORE_UNAVAILABLE");
    throw error;
  }
}

async function commitWrittenMemory(
  context: ToolContext,
  memory: SavedMemory,
  filePath: string,
  assertHeld: () => Promise<void>,
): Promise<{ commit?: string; gitWarning?: "GIT_UNAVAILABLE" }> {
  let result: GitCommitResult;
  try {
    await assertHeld();
    const git = await context.getGit();
    result = await git.commitSave(context.storePath, {
      filePath,
      writer: memory.writer,
      id: memory.id,
      project: memory.project,
      status: memory.status,
      flags: memory.flags,
      beforeCommit: assertHeld,
    });
  } catch (error) {
    await fs.rm(filePath, { force: true }).catch(() => {});
    if (errorCode(error) === LOCK_TIMEOUT_CODE || storeUnavailable(error)) {
      throw error;
    }
    throw new ToolError("GIT_FAILED");
  }

  if (result.status === "failed") {
    if (result.error.reason === GIT_FAILURE_REASONS.OUTCOME_INDETERMINATE) {
      process.stderr.write(
        `[memoir] id=${memory.id} GIT_OUTCOME_INDETERMINATE: commit outcome is unknown\n`,
      );
    }
    await fs.rm(filePath, { force: true }).catch(() => {});
    throw new ToolError("GIT_FAILED");
  }

  if (result.status === "committed") {
    if (result.indexSyncError !== undefined) {
      process.stderr.write(`[memoir] id=${memory.id} GIT_INDEX_SYNC_FAILED\n`);
    }
    return { commit: result.commit };
  }

  return { gitWarning: result.warning };
}

function staleSave(
  memory: SavedMemory,
  commit?: string,
  gitWarning?: "GIT_UNAVAILABLE",
) {
  process.stderr.write(`[memoir] id=${memory.id} INDEX_STALE\n`);
  const warnings: SaveWarning[] = [
    ...(gitWarning ? [gitWarning] : []),
    "INDEX_STALE",
  ];
  return saveResult(memory, { commit, warnings });
}
