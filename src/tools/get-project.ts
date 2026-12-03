import { readableProjects, type ToolContext } from "./context.js";
import {
  TOOL_ERROR_CODES,
  ToolError,
  toToolSuccessResult,
  type ToolCallResponse,
} from "./errors.js";
import { MEMORY_NOTICE, renderMemoryRecords } from "./render-memory.js";
import {
  GET_PROJECT_LIMIT_DEFAULT,
  GET_PROJECT_LIMIT_MAX,
  type GetProjectInput,
  type GetProjectOutput,
} from "./schemas.js";

export async function handleGetProject(
  context: ToolContext,
  clientId: string,
  input: GetProjectInput,
): Promise<ToolCallResponse> {
  const limit = Math.min(
    input.limit ?? GET_PROJECT_LIMIT_DEFAULT,
    GET_PROJECT_LIMIT_MAX,
  );

  const projectResult = await context.withReadIndex((index) => {
    const allowedProjects = readableProjects(clientId, index);
    return index.getProject({
      project: input.project,
      allowedProjects,
      limit,
      cursor: input.cursor,
    });
  });

  if (projectResult === null) {
    throw new ToolError(TOOL_ERROR_CODES.NOT_FOUND);
  }

  const output: GetProjectOutput = {
    notice: MEMORY_NOTICE,
    project: projectResult.project,
    counts: projectResult.counts,
    writers: projectResult.writers,
    tags: projectResult.tags,
    memories: projectResult.memories,
    next_cursor: projectResult.nextCursor,
  };

  context.logEvent("get_project", {
    writer: clientId,
    project: output.project,
    count: output.memories.length,
  });

  return toToolSuccessResult(renderMemoryRecords(output.memories), output);
}
