import {
  formatCreated,
  generateId,
  normalizeLineEndings,
  writeMemoryFile,
  type MemoryFile,
} from "../store/index.js";
import type { ToolContext } from "./context.js";
import {
  TOOL_ERROR_CODES,
  TOOL_WARNING_CODES,
  extractErrorCode,
  mapSavePreWriteError,
  toToolSuccessResult,
  type ToolCallResponse,
  type ToolWarningCode,
} from "./errors.js";
import type { SaveMemoryInput, SaveMemoryOutput } from "./schemas.js";

export interface PreparedSaveMemory {
  readonly status: "active" | "flagged" | "review";
  readonly flags: string[];
  readonly body: string;
  readonly tags: string[];
}

/**
 * Seam for P2-05 (per-client permissions).
 * Phase 1 has no permissions layer.
 */
async function checkWritePermission(
  _clientId: string,
  _project: string,
): Promise<void> {
  // Phase 2 (P2-05) enforces permissions.yaml write access here.
}

/**
 * Seam for P2-03 (save safety pipeline).
 * Phase 1 normalizes line endings to LF (matching serializeMemory) and stores
 * every note as active with no flags.
 */
function prepareMemoryForSave(input: SaveMemoryInput): PreparedSaveMemory {
  return {
    status: "active",
    flags: [],
    body: normalizeLineEndings(input.content),
    tags: input.tags ? [...input.tags] : [],
  };
}

function formatSaveText(output: SaveMemoryOutput): string {
  const warnings = output.warnings ?? [];
  if (warnings.includes(TOOL_WARNING_CODES.DUPLICATE)) {
    return `Duplicate memory already exists in ${output.project} (${output.id}, ${output.status}); nothing written. Warnings: ${warnings.join(", ")}.`;
  }
  const warningSuffix =
    warnings.length > 0 ? ` Warnings: ${warnings.join(", ")}.` : "";
  return `Saved memory ${output.id} to ${output.project} (${output.status}).${warningSuffix}`;
}

function withWarning(
  output: SaveMemoryOutput,
  warning: ToolWarningCode,
): SaveMemoryOutput {
  const existing = output.warnings ?? [];
  if (existing.includes(warning)) {
    return output;
  }
  return {
    ...output,
    warnings: [...existing, warning],
  };
}

export async function handleSaveMemory(
  context: ToolContext,
  clientId: string,
  input: SaveMemoryInput,
): Promise<ToolCallResponse> {
  await checkWritePermission(clientId, input.project);
  const prepared = prepareMemoryForSave(input);

  let persistedOutput: SaveMemoryOutput | null = null;

  try {
    const output = await context.withLock(
      context.storePath,
      async (lock): Promise<SaveMemoryOutput> => {
        const index = await context.ensureWritableIndexUnderLock();

        if (index !== null) {
          let existing = null;
          try {
            existing = index.findDuplicate(
              input.project,
              prepared.body,
              prepared.tags,
            );
          } catch (error) {
            context.invalidateIndex();
            context.logEvent("save_duplicate_lookup_failed", {
              code: extractErrorCode(error) ?? TOOL_ERROR_CODES.INDEX_FAILED,
            });
          }

          if (existing !== null) {
            context.logEvent("save_duplicate", {
              id: existing.id,
              project: existing.project,
              writer: clientId,
            });
            return {
              id: existing.id,
              project: existing.project,
              status: existing.status,
              flags: existing.flags,
              searchable: true,
              warnings: [TOOL_WARNING_CODES.DUPLICATE],
            };
          }
        }

        const id = generateId();
        const created = formatCreated(new Date());
        const memory: MemoryFile = {
          id,
          project: input.project,
          tags: [...prepared.tags],
          writer: clientId,
          created,
          status: prepared.status,
          body: prepared.body,
        };

        // Fence immediately before persisting the file to disk.
        await lock.assertHeld();
        await writeMemoryFile(context.storePath, memory);

        const baseOutput: SaveMemoryOutput = {
          id,
          project: input.project,
          status: prepared.status,
          flags: [...prepared.flags],
          searchable: prepared.status !== "review",
        };
        persistedOutput = baseOutput;

        let indexStale = false;
        try {
          // Fence immediately before mutating the index.
          await lock.assertHeld();
          const currentIndex = context.getCurrentIndex();
          if (
            currentIndex === null ||
            currentIndex.isClosed ||
            currentIndex.isReadOnly
          ) {
            indexStale = true;
          } else {
            await currentIndex.addMemory(input.project, id);
            await context.refreshIndexIdentity();
          }
        } catch (error) {
          indexStale = true;
          context.invalidateIndex();
          context.logEvent("save_index_stale", {
            id,
            code: extractErrorCode(error) ?? TOOL_ERROR_CODES.INDEX_FAILED,
          });
        }

        const finalOutput = indexStale
          ? withWarning(baseOutput, TOOL_WARNING_CODES.INDEX_STALE)
          : baseOutput;
        persistedOutput = finalOutput;

        context.logEvent("save_memory", {
          id,
          project: input.project,
          writer: clientId,
          status: finalOutput.status,
          warnings: finalOutput.warnings?.join(",") ?? "none",
        });

        return finalOutput;
      },
      context.lockOptions,
    );

    return toToolSuccessResult(formatSaveText(output), output);
  } catch (error) {
    // If the file was already written and lock release failed (e.g. LOCK_LOST),
    // never delete the file or report an error; return success with INDEX_STALE.
    if (persistedOutput !== null) {
      const recovered = withWarning(
        persistedOutput,
        TOOL_WARNING_CODES.INDEX_STALE,
      );
      context.invalidateIndex();
      context.logEvent("save_post_write_lock_error", {
        id: recovered.id,
        code: extractErrorCode(error) ?? TOOL_ERROR_CODES.INTERNAL,
      });
      return toToolSuccessResult(formatSaveText(recovered), recovered);
    }

    throw mapSavePreWriteError(error);
  }
}
