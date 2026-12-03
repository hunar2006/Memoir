import { readableProjects, type ToolContext } from "./context.js";
import { ToolError, toolSuccess } from "./errors.js";
import { MEMORY_NOTICE, renderMemoryRecords } from "./render-memory.js";
import type { GetProjectInput } from "./schemas.js";

export async function getProject(
  context: ToolContext,
  client: string,
  input: GetProjectInput,
) {
  const result = await context.read((index) =>
    index.getProject({
      ...input,
      allowedProjects: readableProjects(client, index),
    }),
  );
  if (!result) throw new ToolError("NOT_FOUND");
  const { nextCursor, ...project } = result;
  return toolSuccess(renderMemoryRecords(project.memories), {
    notice: MEMORY_NOTICE,
    ...project,
    next_cursor: nextCursor,
  });
}
