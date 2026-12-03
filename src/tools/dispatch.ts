import {
  countCodePoints,
  MAX_BODY_CODE_POINTS,
  WINDOWS_DEVICE_NAMES,
} from "../store/index.js";
import { assertStoreAvailable, type ToolContext } from "./context.js";
import {
  failureCode,
  ToolError,
  toolFailure,
  type toolSuccess,
} from "./errors.js";
import { getProject } from "./get-project.js";
import { requireClientIdentity } from "./identity.js";
import { listMemories } from "./list-memories.js";
import { saveMemory } from "./save-memory.js";
import {
  validateToolInput,
  validateToolSuccess,
  type ToolInputs,
  type ToolName,
} from "./schemas.js";
import { searchMemory } from "./search-memory.js";

const handlers: {
  [Name in ToolName]: (
    context: ToolContext,
    client: string,
    input: ToolInputs[Name],
  ) => Promise<ReturnType<typeof toolSuccess>>;
} = {
  save_memory: saveMemory,
  search_memory: searchMemory,
  get_project: getProject,
  list_memories: listMemories,
};

export async function dispatchToolCall<Name extends ToolName>(
  context: ToolContext,
  name: Name,
  raw: unknown,
) {
  try {
    return await context.run(async () => {
      const client = requireClientIdentity();
      const input = validateToolInput(name, raw);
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

      const result = await handlers[name](context, client, input);
      validateToolSuccess(name, result.structuredContent);
      return result;
    });
  } catch (error) {
    return toolFailure(
      failureCode(error),
      error instanceof ToolError ? error.secretLabels : undefined,
    );
  }
}
