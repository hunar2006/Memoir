import fs from "node:fs/promises";
import { GIT_FAILURE_REASONS, type GitCommitResult } from "../git/index.js";
import type { MemoryIndex } from "../index/index.js";
import { canReadProject, canWriteProject } from "../permissions/index.js";
import { classifyMemory, scoreMemory } from "../safety/pipeline.js";
import { MAX_BRIEF_CODE_POINTS } from "../importers/run.js";
import {
  countCodePoints,
  formatCreated,
  generateId,
  projectDir,
  projectsDir,
  reviewDir,
  writeMemoryFile,
  type MemoryFile,
  type MemoryStatus,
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

function saveResult(
  record: {
    id: string;
    project: string;
    status: MemoryStatus;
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
  const summary =
    status === "review"
      ? `${duplicate ? "Already held" : "Held"} memory ${id} for review in ${project}.`
      : `${duplicate ? "Already saved" : "Saved"} memory ${id} in ${project}.`;
  return toolSuccess(
    `${summary}${warnings.length ? ` ${warnings.join(", ")}.` : ""}${similar.length ? ` Similar notes: ${similar.join(", ")}.` : ""}`,
    {
      id,
      project,
      status,
      flags,
      searchable: status !== "review",
      ...(options?.commit !== undefined ? { commit: options.commit } : {}),
      ...(warnings.length > 0 ? { warnings: [...warnings] } : {}),
      ...(similar.length > 0 ? { similar: [...similar] } : {}),
    },
  );
}

async function ensureDirectory(dir: string): Promise<void> {
  try {
    await fs.mkdir(dir);
  } catch (error) {
    if (errorCode(error) !== "EEXIST") throw error;
    if (!(await fs.lstat(dir)).isDirectory())
      throw new ToolError("STORE_UNAVAILABLE");
  }
}

export async function saveMemory(
  context: ToolContext,
  client: string,
  input: SaveMemoryInput,
) {
  const permission = await context.loadClientPermission(client);
  if (!canWriteProject(permission, input.project)) {
    throw new ToolError("PERMISSION_DENIED");
  }

  const { safety } = context;
  const tags = input.tags ?? [];
  const scored = scoreMemory({
    content: input.content,
    tags,
    profile: safety.profile,
  });
  if (scored.score === null)
    throw new ToolError("SECRET_DETECTED", scored.secretLabels);
  const { body } = scored;
  if (body.length === 0) throw new ToolError("INVALID_INPUT");
  // D-76, D-83: briefs and instructions steer every agent, so only the user makes them live.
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
  const status = reserved ? "review" : classifyMemory(scored, safety.cutoffs);
  // D-57: a duplicate hit would reveal notes to a client that cannot read the project.
  const checkDuplicates = canReadProject(permission, input.project);
  if (input.supersedes && !checkDuplicates)
    throw new ToolError("INVALID_INPUT");
  const stamp = await gitStamp(context.storePath, input.project);

  let written:
    | {
        memory: MemoryFile;
        commit?: string;
        gitWarning?: "GIT_UNAVAILABLE";
      }
    | undefined;
  let completed: ReturnType<typeof saveResult> | undefined;
  try {
    return await withWriteLock(
      context.storePath,
      async (lock) => {
        let index: MemoryIndex | undefined;
        let existing;
        if (status !== "review") {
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
        }
        // D-79: a new handoff replaces the project's previous one.
        if (index && tags.includes("handoff") && checkDuplicates) {
          const previous = index.list({
            project: input.project,
            tags: ["handoff"],
            status: "active",
            limit: 1,
          }).items[0];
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

        const memory: MemoryFile = {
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
                flags: [...(reserved ? [reserved] : []), ...scored.labels],
              }),
          ...(supersedes.length > 0 ? { supersedes } : {}),
          ...stamp,
        };
        if (status === "review") {
          await ensureDirectory(reviewDir(context.storePath));
        } else {
          await ensureDirectory(projectsDir(context.storePath));
          await ensureDirectory(projectDir(context.storePath, memory.project));
        }
        await lock.assertHeld();
        const filePath = await writeMemoryFile(context.storePath, memory, {
          beforeRename: () => lock.assertHeld(),
        });

        const committed = await commitWrittenMemory(
          context,
          memory,
          filePath,
          () => lock.assertHeld(),
        );
        const { commit, gitWarning } = committed;
        if (status === "review") {
          return (completed = saveResult(memory, {
            commit,
            warnings: gitWarning ? [gitWarning] : undefined,
          }));
        }
        written = { memory, commit, gitWarning };

        if (!index) {
          return (completed = staleSave(memory, commit, gitWarning));
        }
        await lock.assertHeld();
        await index.addMemory(memory.project, memory.id);
        return (completed = saveResult(memory, {
          commit,
          warnings: gitWarning ? [gitWarning] : undefined,
          similar,
        }));
      },
      { waitTimeoutMs: 10_000 },
    );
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
  memory: MemoryFile,
  filePath: string,
  assertHeld: () => Promise<void>,
): Promise<{ commit?: string; gitWarning?: "GIT_UNAVAILABLE" }> {
  let result: GitCommitResult;
  try {
    await assertHeld();
    result =
      memory.status === "review"
        ? await context.git.commitHold(context.storePath, {
            filePath,
            writer: memory.writer,
            id: memory.id,
            project: memory.project,
            flags: memory.flags,
            beforeCommit: assertHeld,
          })
        : await context.git.commitSave(context.storePath, {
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
  memory: MemoryFile,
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
