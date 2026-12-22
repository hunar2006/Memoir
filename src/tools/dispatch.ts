import {
  countCodePoints,
  detectProject,
  MAX_BODY_CODE_POINTS,
  serverCandidates,
  WINDOWS_DEVICE_NAMES,
} from "../store/index.js";
import { PLUGIN_LAUNCHER, recordContact } from "../store/contacts.js";
import { assertStoreAvailable, type ToolContext } from "./context.js";
import {
  failureCode,
  isNoAccess,
  saveFailureReceipts,
  ToolError,
  UnknownCommitOutcome,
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
      let input = validateToolInput(name, raw);
      // D-74: save_memory and get_project fall back to the detected project.
      if (
        (name === "save_memory" || name === "get_project") &&
        input.project === undefined
      ) {
        const found = await detectProject(
          context.storePath,
          serverCandidates(),
        );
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

      const result = await handlers[name](context, client, input);
      validateToolSuccess(name, result.structuredContent);
      // D-125: only a call this app was allowed to make counts as contact, so a refused,
      // broken or nothing-readable call never shows an app as Connected. Losing the time
      // never fails the call.
      if (!isNoAccess(result))
        await recordContact(
          context.storePath,
          client,
          process.env.MEMOIR_LAUNCHER === PLUGIN_LAUNCHER,
        ).catch(() => undefined);
      return result;
    }, name === "save_memory");
  } catch (error) {
    const code = failureCode(error);
    return toolFailure(
      code,
      error instanceof ToolError ? error.secretLabels : undefined,
      error instanceof ToolError ? error.detail : undefined,
      name !== "save_memory"
        ? undefined
        : error instanceof UnknownCommitOutcome
          ? "Save may not have completed: Git commit outcome unknown"
          : saveFailureReceipts[code],
    );
  }
}
