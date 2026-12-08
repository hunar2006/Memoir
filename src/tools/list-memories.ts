import type { IndexedMemory } from "../index/index.js";
import {
  canReadProject,
  resolveReadScope,
  type ReadScope,
} from "../permissions/index.js";
import type { ListCursorBinding, ToolContext } from "./context.js";
import { ToolError, toolSuccess } from "./errors.js";
import {
  MEMORY_NOTICE,
  memoryDisplayPreview,
  memoryPreview,
  renderMemoryRecords,
} from "./render-memory.js";
import type { ListMemoriesInput } from "./schemas.js";

function buildCursorBinding(
  client: string,
  scope: ReadScope,
  input: ListMemoriesInput,
): ListCursorBinding {
  return {
    client,
    scope,
    project: input.project ?? null,
    tags: input.tags ?? null,
    writer: input.writer ?? null,
    status: input.status ?? null,
  };
}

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
    items.map((item) => ({
      ...item,
      content: memoryDisplayPreview(item.content),
    })),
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
  onDiagnostic?: (line: string) => void,
) {
  const permission = await context.loadClientPermission(client, onDiagnostic);
  const scope = resolveReadScope(permission);
  const binding = buildCursorBinding(client, scope, input);

  if (input.project !== undefined) {
    const project = input.project;
    if (!canReadProject(permission, project)) {
      throw new ToolError("NOT_FOUND");
    }
    const allowed = scope.kind === "projects" ? scope.projects : undefined;
    const { projects, items, nextCursor } = await context.read((index) => {
      if (index.listProjects([project]).length === 0) {
        throw new ToolError("NOT_FOUND");
      }
      const innerCursor =
        input.cursor !== undefined
          ? context.unwrapListCursor(binding, input.cursor)
          : undefined;
      return {
        projects: index.listProjects(allowed),
        ...index.list({
          ...input,
          includeSuperseded: input.include_superseded,
          ...(innerCursor === undefined ? {} : { cursor: innerCursor }),
          projects: [project],
        }),
      };
    });
    const signedCursor =
      nextCursor === null ? null : context.wrapListCursor(binding, nextCursor);
    return formatListResult(projects, items, signedCursor);
  }

  if (scope.kind === "none") {
    if (input.cursor !== undefined) {
      throw new ToolError("INVALID_INPUT");
    }
    return formatListResult([], [], null);
  }

  const innerCursor =
    input.cursor !== undefined
      ? context.unwrapListCursor(binding, input.cursor)
      : undefined;
  const allowed = scope.kind === "projects" ? scope.projects : undefined;
  const { projects, items, nextCursor } = await context.read((index) => {
    const visibleProjects = index.listProjects(allowed);
    if (visibleProjects.length === 0) {
      if (innerCursor !== undefined) {
        throw new ToolError("INVALID_INPUT");
      }
      return { projects: [], items: [], nextCursor: null };
    }
    return {
      projects: visibleProjects,
      ...index.list({
        ...input,
        includeSuperseded: input.include_superseded,
        ...(innerCursor === undefined ? {} : { cursor: innerCursor }),
        projects: visibleProjects,
      }),
    };
  });
  const signedCursor =
    nextCursor === null ? null : context.wrapListCursor(binding, nextCursor);
  return formatListResult(projects, items, signedCursor);
}
