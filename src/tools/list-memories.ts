import type { IndexedMemory } from "../index/index.js";
import { canReadProject, resolveReadScope } from "../permissions/index.js";
import type { ToolContext } from "./context.js";
import { ToolError, toolSuccess } from "./errors.js";
import {
  MEMORY_NOTICE,
  memoryPreview,
  renderMemoryRecords,
} from "./render-memory.js";
import type { ListMemoriesInput } from "./schemas.js";

function formatListResult(
  projects: string[],
  items: IndexedMemory[],
  nextCursor: string | null,
) {
  const listed = items.map(({ content, ...item }) => ({
    ...item,
    preview: memoryPreview(content),
  }));
  const text = renderMemoryRecords(
    listed.map((item) => ({ ...item, content: item.preview })),
  );
  return toolSuccess(text, {
    notice: MEMORY_NOTICE,
    projects,
    items: listed,
    next_cursor: nextCursor,
  });
}

export async function listMemories(
  context: ToolContext,
  client: string,
  input: ListMemoriesInput,
) {
  const permission = await context.loadClientPermission(client);
  if (input.project !== undefined) {
    const project = input.project;
    if (!canReadProject(permission, project)) {
      throw new ToolError("NOT_FOUND");
    }
    const scope = resolveReadScope(permission);
    const allowed = scope.kind === "projects" ? scope.projects : undefined;
    const { projects, items, nextCursor } = await context.read((index) => {
      if (index.listProjects([project]).length === 0) {
        throw new ToolError("NOT_FOUND");
      }
      return {
        projects: index.listProjects(allowed),
        ...index.list(
          allowed === undefined ? input : { ...input, projects: allowed },
        ),
      };
    });
    return formatListResult(projects, items, nextCursor);
  }

  const scope = resolveReadScope(permission);
  if (scope.kind === "none") {
    if (input.cursor !== undefined) {
      throw new ToolError("INVALID_INPUT");
    }
    return formatListResult([], [], null);
  }

  const allowed = scope.kind === "projects" ? scope.projects : undefined;
  const { projects, items, nextCursor } = await context.read((index) => ({
    projects: index.listProjects(allowed),
    ...index.list(
      allowed === undefined ? input : { ...input, projects: allowed },
    ),
  }));
  return formatListResult(projects, items, nextCursor);
}
