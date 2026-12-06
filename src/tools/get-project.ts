import { canReadProject } from "../permissions/index.js";
import type { ToolContext } from "./context.js";
import { ToolError, toolSuccess } from "./errors.js";
import { MEMORY_NOTICE, renderMemoryRecords } from "./render-memory.js";
import type { GetProjectInput } from "./schemas.js";

export async function getProject(
  context: ToolContext,
  client: string,
  input: GetProjectInput,
) {
  const permission = await context.loadClientPermission(client);
  if (!canReadProject(permission, input.project)) {
    throw new ToolError("NOT_FOUND");
  }
  const result = await context.read((index) => {
    if (index.getProjectSummary(input.project, [input.project]) === null) {
      throw new ToolError("NOT_FOUND");
    }
    return index.getProject({
      ...input,
      project: input.project,
      includeSuperseded: input.include_superseded,
      allowedProjects: [input.project],
    });
  });
  if (!result) throw new ToolError("NOT_FOUND");
  const { nextCursor, ...project } = result;
  return toolSuccess(renderMemoryRecords(project.memories), {
    notice: MEMORY_NOTICE,
    ...project,
    next_cursor: nextCursor,
  });
}
