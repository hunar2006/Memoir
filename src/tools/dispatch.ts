import {
  countCodePoints,
  MAX_BODY_CODE_POINTS,
  WINDOWS_DEVICE_NAMES,
} from "../store/validate.js";
import { assertStoreAvailable, type ToolContext } from "./context.js";
import {
  failureCode,
  ToolError,
  toolFailure,
  type toolSuccess,
} from "./errors.js";
import { requireClientIdentity } from "./identity.js";
import {
  validateToolInput,
  validateToolSuccess,
  type ToolInputs,
  type ToolName,
} from "./schemas.js";
import { searchMemory } from "./search-memory.js";

export interface DispatchOverrides {
  /** Connection-bound client identity (set by the shared daemon handshake). */
  readonly client?: string;
  /** Connection-bound project directory candidates (never read from tool args). */
  readonly projectDirs?: readonly string[];
  /** Optional per-call sink for safe diagnostic stderr lines (e.g. daemon -> shim forwarding). */
  readonly onDiagnostic?: (line: string) => void;
}

export async function dispatchToolCall<Name extends ToolName>(
  context: ToolContext,
  name: Name,
  raw: unknown,
  overrides?: DispatchOverrides,
) {
  try {
    const client =
      overrides?.client !== undefined
        ? requireClientIdentity(overrides.client)
        : requireClientIdentity();
    let input = validateToolInput(name, raw);
    // D-74: save_memory and get_project fall back to the detected project.
    if (
      (name === "save_memory" || name === "get_project") &&
      input.project === undefined
    ) {
      const { detectProject, serverCandidates } = await import(
        "../store/links.js"
      );
      const candidates =
        overrides?.projectDirs !== undefined
          ? overrides.projectDirs.map((folder, index) => ({
              folder,
              explicit: index < overrides.projectDirs!.length - 1,
              source: "session",
            }))
          : serverCandidates();
      const found = await detectProject(context.storePath, candidates);
      if (!found.ok)
        throw new ToolError("INVALID_INPUT", undefined, found.reason);
      input = { ...input, project: found.project };
    }
    if (input.project && WINDOWS_DEVICE_NAMES.has(input.project)) {
      throw new ToolError("INVALID_INPUT");
    }
    if (
      "content" in input &&
      countCodePoints(input.content) > MAX_BODY_CODE_POINTS
    ) {
      throw new ToolError("CONTENT_TOO_LARGE");
    }
    await assertStoreAvailable(context.storePath);

    let result: ReturnType<typeof toolSuccess>;
    if (name === "save_memory") {
      // Load save pipeline lazily; read-only pre-work overlaps across concurrent
      // writers before entering context.run() + withWriteLock inside saveMemory.
      const { saveMemory } = await import("./save-memory.js");
      result = await saveMemory(
        context,
        client,
        input as ToolInputs["save_memory"],
        overrides?.projectDirs,
        overrides?.onDiagnostic,
      );
    } else if (name === "search_memory") {
      result = await context.run(() =>
        searchMemory(
          context,
          client,
          input as ToolInputs["search_memory"],
          overrides?.onDiagnostic,
        ),
      );
    } else if (name === "get_project") {
      const { getProject } = await import("./get-project.js");
      result = await context.run(() =>
        getProject(
          context,
          client,
          input as ToolInputs["get_project"],
          overrides?.projectDirs,
          overrides?.onDiagnostic,
        ),
      );
    } else {
      const { listMemories } = await import("./list-memories.js");
      result = await context.run(() =>
        listMemories(
          context,
          client,
          input as ToolInputs["list_memories"],
          overrides?.onDiagnostic,
        ),
      );
    }
    validateToolSuccess(name, result.structuredContent);
    return result;
  } catch (error) {
    return toolFailure(
      failureCode(error),
      error instanceof ToolError ? error.secretLabels : undefined,
      error instanceof ToolError ? error.detail : undefined,
    );
  }
}
