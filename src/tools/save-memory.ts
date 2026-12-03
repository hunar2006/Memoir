import fs from "node:fs/promises";
import type { MemoryIndex } from "../index/index.js";
import { canReadProject, canWriteProject } from "../permissions/index.js";
import { classifyMemory, scoreMemory } from "../safety/pipeline.js";
import {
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

type SaveWarning = "DUPLICATE" | "INDEX_STALE";

function saveResult(
  record: {
    id: string;
    project: string;
    status: MemoryStatus;
    flags?: string[];
  },
  warning?: SaveWarning,
) {
  const { id, project, status, flags = [] } = record;
  const action = warning === "DUPLICATE" ? "Already saved" : "Saved";
  return toolSuccess(
    `${action} memory ${id} in ${project}.${warning ? ` ${warning}.` : ""}`,
    {
      id,
      project,
      status,
      flags,
      searchable: status !== "review",
      ...(warning ? { warnings: [warning] } : {}),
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
  const status = classifyMemory(scored, safety.cutoffs);
  // D-57: a duplicate hit would reveal notes to a client that cannot read the project.
  const checkDuplicates = canReadProject(permission, input.project);

  let written: MemoryFile | undefined;
  let completed: ReturnType<typeof saveResult> | undefined;
  try {
    return await withWriteLock(context.storePath, async (lock) => {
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
        return (completed = saveResult(existing, "DUPLICATE"));
      }

      const memory: MemoryFile = {
        id: generateId(),
        project: input.project,
        tags,
        writer: client,
        created: formatCreated(new Date()),
        status,
        body,
        ...(status === "active" ? {} : { flags: [...scored.labels] }),
      };
      if (status === "review") {
        await ensureDirectory(reviewDir(context.storePath));
      } else {
        await ensureDirectory(projectsDir(context.storePath));
        await ensureDirectory(projectDir(context.storePath, memory.project));
      }
      await lock.assertHeld();
      await writeMemoryFile(context.storePath, memory, {
        beforeRename: () => lock.assertHeld(),
      });
      if (status === "review") return (completed = saveResult(memory));
      written = memory;

      if (!index) return (completed = staleSave(memory));
      await lock.assertHeld();
      await index.addMemory(memory.project, memory.id);
      return (completed = saveResult(memory));
    });
  } catch (error) {
    if (completed) {
      process.stderr.write("[memoir] LOCK_RELEASE_FAILED\n");
      return completed;
    }
    if (written) {
      context.invalidateIndex();
      return staleSave(written);
    }
    if (errorCode(error) === LOCK_TIMEOUT_CODE)
      throw new ToolError("LOCK_TIMEOUT");
    if (storeUnavailable(error)) throw new ToolError("STORE_UNAVAILABLE");
    throw error;
  }
}

function staleSave(memory: MemoryFile) {
  process.stderr.write(`[memoir] id=${memory.id} INDEX_STALE\n`);
  return saveResult(memory, "INDEX_STALE");
}
