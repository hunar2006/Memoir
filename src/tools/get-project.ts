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
    // D-76: the newest brief that is not superseded; active or flagged.
    const brief = index.list({
      project: input.project,
      tags: ["brief"],
      limit: 1,
    }).items[0];
    const page = index.getProject({
      ...input,
      project: input.project,
      includeSuperseded: input.include_superseded,
      allowedProjects: [input.project],
    });
    return page && { page, brief };
  });
  if (!result) throw new ToolError("NOT_FOUND");
  const { nextCursor, ...project } = result.page;
  const { brief } = result;
  return toolSuccess(renderMemoryRecords(project.memories), {
    notice: MEMORY_NOTICE,
    ...project,
    ...(brief
      ? {
          brief: {
            id: brief.id,
            content: brief.content,
            writer: brief.writer,
            created: brief.created,
          },
        }
      : {}),
    next_cursor: nextCursor,
  });
}
