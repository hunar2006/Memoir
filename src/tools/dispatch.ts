import type { ToolContext } from "./context.js";
import {
  TOOL_ERROR_CODES,
  ToolError,
  toToolErrorResult,
  type ToolCallResponse,
} from "./errors.js";
import { handleGetProject } from "./get-project.js";
import { requireClientIdentity } from "./identity.js";
import { handleListMemories } from "./list-memories.js";
import { handleSaveMemory } from "./save-memory.js";
import {
  validateToolInput,
  type GetProjectInput,
  type ListMemoriesInput,
  type SaveMemoryInput,
  type SearchMemoryInput,
  type ToolName,
} from "./schemas.js";
import { handleSearchMemory } from "./search-memory.js";

/**
 * Central tool execution pipeline for a recognized tool name.
 *
 * Enforced check order (one place for all four tools):
 * 1. Client identity (MEMOIR_CLIENT missing, invalid, or reserved -> CLIENT_UNIDENTIFIED)
 * 2. Ajv schema validation using unmodified SPEC 7 schemas (-> INVALID_INPUT)
 * 3. Windows device name check on project slug (-> INVALID_INPUT)
 * 4. Save content size check in Unicode code points before normalization (-> CONTENT_TOO_LARGE)
 * 5. Store availability check (-> STORE_UNAVAILABLE)
 * 6. Tool operation
 */
export async function dispatchToolCall(
  context: ToolContext,
  name: ToolName,
  rawArguments: unknown,
): Promise<ToolCallResponse> {
  try {
    const clientId = requireClientIdentity(context.env);
    const validatedInput = validateToolInput(name, rawArguments);
    await context.assertStoreAvailable();

    switch (name) {
      case "save_memory":
        return await handleSaveMemory(
          context,
          clientId,
          validatedInput as SaveMemoryInput,
        );
      case "search_memory":
        return await handleSearchMemory(
          context,
          clientId,
          validatedInput as SearchMemoryInput,
        );
      case "get_project":
        return await handleGetProject(
          context,
          clientId,
          validatedInput as GetProjectInput,
        );
      case "list_memories":
        return await handleListMemories(
          context,
          clientId,
          validatedInput as ListMemoriesInput,
        );
    }
  } catch (error) {
    if (error instanceof ToolError) {
      context.logEvent("tool_error", {
        tool: name,
        code: error.code,
      });
      return toToolErrorResult(error);
    }

    context.logEvent("tool_internal_error", {
      tool: name,
      code: TOOL_ERROR_CODES.INTERNAL,
    });
    return toToolErrorResult(new ToolError(TOOL_ERROR_CODES.INTERNAL));
  }
}
