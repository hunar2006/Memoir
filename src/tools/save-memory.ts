import { previousHandoff } from "./handoffs.js";
import { isUserConfirmedInstruction } from "./trusted.js";
import fs from "node:fs/promises";
import {
  GIT_FAILURE_REASONS,
  type GitCommitResult,
  type SaveMemoryStatus,
} from "../git/index.js";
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
  readMemoryFile,
  writeMemoryFile,
  type MemoryFile,
} from "../store/index.js";
import { LOCK_TIMEOUT_CODE, withWriteLock } from "../store/lock.js";
import type { ToolContext } from "./context.js";
import {
  errorCode,
  storeUnavailable,
  ToolError,
  UnknownCommitOutcome,
  toolSuccess,
} from "./errors.js";
import type { SaveMemoryInput } from "./schemas.js";
import { currentT3Thread } from "../store/t3-code.js";
import { gitStamp } from "./git-stamp.js";
import { GIT_BRANCH_PATTERN } from "../store/format.js";
import { escapedDisplayLine } from "./render-memory.js";
import {
  findRelated,
  SAME_TARGET_REASON,
  type NoteConflict,
} from "./similar.js";
import { haveSameTagSet } from "../index/hash.js";
import path from "node:path";

type SaveWarning =
  | "DUPLICATE"
  | "INDEX_STALE"
  | "GIT_UNAVAILABLE"
  | "SIMILAR"
  | "CONFLICT"
  | "LONG";

// D-107: every read pays for these characters again, so long saves are capped or flagged.
export const MAX_HANDOFF_CODE_POINTS = 2_000;
export const LONG_NOTE_CODE_POINTS = 600;

// D-84: a new save is never held, so it is always active or flagged.
type SavedMemory = MemoryFile & { status: SaveMemoryStatus };

function saveResult(
  record: {
    id: string;
    project: string;
    status: SaveMemoryStatus;
    flags?: string[];
    tags?: readonly string[];
    git_branch?: string;
  },
  options?: {
    commit?: string;
    warnings?: readonly SaveWarning[];
    similar?: readonly string[];
    conflicts?: readonly NoteConflict[];
    long?: boolean;
  },
) {
  const { id, project, status, flags = [] } = record;
  const similar = options?.similar ?? [];
  const conflicts = options?.conflicts ?? [];
  const warnings: SaveWarning[] = [
    ...(options?.warnings ?? []),
    ...(similar.length > 0 ? (["SIMILAR"] as const) : []),
    ...(conflicts.length > 0 ? (["CONFLICT"] as const) : []),
    ...(options?.long ? (["LONG"] as const) : []),
  ];
  const summary = `${saveReceipt(record, warnings)}\nMemory ${id} in ${project}.`;
  return toolSuccess(
    `${summary}${warnings.length ? ` ${warnings.join(", ")}.` : ""}${similar.length ? ` Similar notes: ${similar.join(", ")}.` : ""}${conflicts.length ? ` May disagree with: ${conflicts.map((c) => `${c.id} (${c.reason})`).join(", ")}. Ask the user which is right.` : ""}${options?.long ? " It is over 600 characters; a shorter note costs less to read next time, so do not save another copy." : ""}`,
    {
      id,
      project,
      status,
      flags,
      searchable: true,
      ...(options?.commit !== undefined ? { commit: options.commit } : {}),
      ...(warnings.length > 0 ? { warnings: [...warnings] } : {}),
      ...(similar.length > 0 ? { similar: [...similar] } : {}),
      ...(conflicts.length > 0 ? { conflicts: [...conflicts] } : {}),
    },
  );
}

// D-128: the first line says plainly what happened to the save.
export function saveReceipt(
  record: {
    project: string;
    status: SaveMemoryStatus;
    tags?: readonly string[];
    git_branch?: string;
  },
  warnings: readonly SaveWarning[],
): string {
  if (warnings.includes("DUPLICATE"))
    return "Already saved, no duplicate created";
  const branch =
    record.git_branch && GIT_BRANCH_PATTERN.test(record.git_branch)
      ? ` on ${escapedDisplayLine(record.git_branch)}`
      : "";
  const where = record.tags?.includes("handoff")
    ? `Handoff saved to ${record.project}${branch}`
    : `Saved to ${record.project}`;
  const flagged =
    record.status === "active" ? "" : " with a warning, visible to your apps";
  const stale = warnings.includes("INDEX_STALE")
    ? "; search will show it after the index is rebuilt"
    : "";
  return `${where}${flagged}${stale}`;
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
    newText: true,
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
  if (
    tags.includes("handoff") &&
    countCodePoints(input.content) > MAX_HANDOFF_CODE_POINTS
  )
    throw new ToolError(
      "CONTENT_TOO_LARGE",
      undefined,
      "A handoff is at most 2,000 characters. Keep the goal, next steps and open questions; leave out what is already in git.",
    );
  const long = countCodePoints(body) > LONG_NOTE_CODE_POINTS;
  // D-84: nothing waits for approval; a note that looks like an attack is saved flagged.
  const status: "active" | "flagged" =
    classifyMemory(scored, safety.cutoffs) === "active" ? "active" : "flagged";
  // D-57: a duplicate hit would reveal notes to a client that cannot read the project.
  const checkDuplicates = canReadProject(permission, input.project);
  if (input.supersedes && !checkDuplicates)
    throw new ToolError("INVALID_INPUT");
  const stamp = await gitStamp(context.storePath, input.project);

  let written:
    | {
        memory: SavedMemory;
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
        {
          try {
            index = await context.writableIndex(lock);
            try {
              if (checkDuplicates)
                existing = index.findDuplicate(input.project, body, tags, {
                  visibleOnly: true,
                });
            } catch (error) {
              if (errorCode(error) !== "INDEX_CLOSED") throw error;
              context.invalidateIndex();
              index = await context.writableIndex(lock);
              if (checkDuplicates)
                existing = index.findDuplicate(input.project, body, tags, {
                  visibleOnly: true,
                });
            }
          } catch (error) {
            context.invalidateIndex();
            if (errorCode(error) === "STORE_UNAVAILABLE") throw error;
            index = undefined;
          }
        }

        // A retry while the index is down must not write a second copy.
        if (!index && checkDuplicates)
          existing = await findDuplicateOnDisk(
            context.storePath,
            input.project,
            body,
            tags,
          );

        let supersedes = input.supersedes ?? [];
        // Saving the same text again to replace an older note: the new copy replaces both.
        const replacesMore =
          existing !== undefined &&
          existing !== null &&
          supersedes.some(
            (id) => id !== existing!.id && !existing!.supersedes?.includes(id),
          );
        if (existing && replacesMore && !supersedes.includes(existing.id)) {
          if (supersedes.length >= 5)
            throw new ToolError(
              "INVALID_INPUT",
              undefined,
              `This text is already saved as ${existing.id}. Replacing it too makes more than 5 notes; pass 4 or fewer ids in supersedes.`,
            );
          supersedes = [...supersedes, existing.id];
        }

        if (existing && !replacesMore) {
          await lock.assertHeld();
          return (completed = saveResult(existing, {
            warnings: ["DUPLICATE"],
          }));
        }

        // Without the index we cannot tell whether a target is a protected rule.
        if (!index && supersedes.length > 0)
          throw new ToolError(
            "INDEX_FAILED",
            undefined,
            "Cannot check what supersedes replaces while the index is unavailable. Run memoir reindex and try again.",
          );
        const conflicts: NoteConflict[] = [];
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
              (note.tags.includes("instruction") ||
                note.tags.includes("brief")) &&
              isUserConfirmedInstruction(note),
          );
          if (protectedRule)
            throw new ToolError(
              "PERMISSION_DENIED",
              undefined,
              "Agents may not replace a user-written or user-promoted instruction or brief.",
            );
          // Two apps replaced one note without seeing each other's answer.
          for (const { superseded_by } of found) {
            // Name the note the user can see, not one that was itself replaced.
            let other = superseded_by;
            for (const seen = new Set<string>(); other && !seen.has(other);) {
              seen.add(other);
              other = index.getById(other)?.superseded_by ?? other;
            }
            if (
              other &&
              !supersedes.includes(other) &&
              !conflicts.some((c) => c.id === other)
            )
              conflicts.push({ id: other, reason: SAME_TARGET_REASON });
          }
        }
        // D-87: a new handoff replaces the previous one on the same branch only.
        if (index && tags.includes("handoff") && checkDuplicates) {
          const previous = previousHandoff(
            index,
            input.project,
            stamp.git_branch,
          );
          if (
            previous &&
            !supersedes.includes(previous.id) &&
            supersedes.length < 5
          )
            supersedes = [...supersedes, previous.id];
        }

        // D-73: looked up before the new note is indexed, so it can't match itself.
        const related =
          index && checkDuplicates
            ? findRelated(index, input.project, body, tags)
            : { similar: [], conflicts: [] };
        for (const conflict of related.conflicts)
          if (
            conflicts.length < 5 &&
            !supersedes.includes(conflict.id) &&
            !conflicts.some((c) => c.id === conflict.id)
          )
            conflicts.push(conflict);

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
                flags: [...scored.labels],
              }),
          ...(supersedes.length > 0 ? { supersedes } : {}),
          ...stamp,
          ...currentT3Thread(),
        };
        await ensureDirectory(projectsDir(context.storePath));
        await ensureDirectory(projectDir(context.storePath, memory.project));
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
        written = { memory, commit, gitWarning };

        if (!index) {
          return (completed = staleSave(memory, commit, gitWarning, long));
        }
        await lock.assertHeld();
        await index.addMemory(memory.project, memory.id);
        return (completed = saveResult(memory, {
          commit,
          warnings: gitWarning ? [gitWarning] : undefined,
          similar: related.similar.filter((id) => !supersedes.includes(id)),
          conflicts,
          long,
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
      return staleSave(
        written.memory,
        written.commit,
        written.gitWarning,
        long,
      );
    }
    if (errorCode(error) === LOCK_TIMEOUT_CODE)
      throw new ToolError("LOCK_TIMEOUT");
    if (storeUnavailable(error)) throw new ToolError("STORE_UNAVAILABLE");
    throw error;
  }
}

// shortcut: reads every note in the project, only on the rare no-index path; fine until projects hold many thousands of notes.
async function findDuplicateOnDisk(
  storePath: string,
  project: string,
  body: string,
  tags: readonly string[],
): Promise<SavedMemory | undefined> {
  const dir = projectDir(storePath, project);
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    throw error;
  }
  const replaced = new Set<string>();
  const matches: SavedMemory[] = [];
  for (const name of names.sort()) {
    if (!name.endsWith(".md")) continue;
    const parsed = await readMemoryFile(path.join(dir, name)).catch(() => null);
    if (!parsed?.ok) continue;
    const { memory } = parsed;
    for (const id of memory.supersedes ?? []) replaced.add(id);
    if (
      memory.project === project &&
      memory.body === body &&
      haveSameTagSet(memory.tags, tags)
    )
      matches.push(memory as SavedMemory);
  }
  return matches.find((memory) => !replaced.has(memory.id));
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
    result = await context.git.commitSave(context.storePath, {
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
    const unknown =
      result.error.reason === GIT_FAILURE_REASONS.OUTCOME_INDETERMINATE;
    if (unknown) {
      process.stderr.write(
        `[memoir] id=${memory.id} GIT_OUTCOME_INDETERMINATE: commit outcome is unknown\n`,
      );
    }
    await fs.rm(filePath, { force: true }).catch(() => {});
    if (unknown) throw new UnknownCommitOutcome();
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
  long = false,
) {
  process.stderr.write(`[memoir] id=${memory.id} INDEX_STALE\n`);
  const warnings: SaveWarning[] = [
    ...(gitWarning ? [gitWarning] : []),
    "INDEX_STALE",
  ];
  return saveResult(memory, { commit, warnings, long });
}
