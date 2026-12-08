import { canReadProject, resolveReadScope } from "../permissions/policy.js";
import type { ToolContext } from "./context.js";
import { ToolError, toolSuccess } from "./errors.js";
import { MEMORY_NOTICE, renderMemoryRecords } from "./render-memory.js";
import type { SearchMemoryInput } from "./schemas.js";

export async function searchMemory(
  context: ToolContext,
  client: string,
  input: SearchMemoryInput,
  onDiagnostic?: (line: string) => void,
) {
  const permission = await context.loadClientPermission(client, onDiagnostic);
  if (input.project !== undefined) {
    const project = input.project;
    if (!canReadProject(permission, project)) {
      throw new ToolError("NOT_FOUND");
    }
    const result = await context.read((index) => {
      if (index.listProjects([project]).length === 0) {
        throw new ToolError("NOT_FOUND");
      }
      return index.search({
        ...input,
        includeSuperseded: input.include_superseded,
        projects: [project],
      });
    });
    return toolSuccess(renderMemoryRecords(result.results), {
      notice: MEMORY_NOTICE,
      ...result,
    });
  }

  const scope = resolveReadScope(permission);
  if (scope.kind === "none") {
    return toolSuccess(renderMemoryRecords([]), {
      notice: MEMORY_NOTICE,
      results: [],
      truncated: false,
    });
  }

  const result = await context.read((index) =>
    index.search(
      scope.kind === "all"
        ? { ...input, includeSuperseded: input.include_superseded }
        : {
            ...input,
            includeSuperseded: input.include_superseded,
            projects: scope.projects,
          },
    ),
  );
  return toolSuccess(renderMemoryRecords(result.results), {
    notice: MEMORY_NOTICE,
    ...result,
  });
}
