import { readableProjects, type ToolContext } from "./context.js";
import { toolSuccess } from "./errors.js";
import {
  MEMORY_NOTICE,
  memoryPreview,
  renderMemoryRecords,
} from "./render-memory.js";
import type { ListMemoriesInput } from "./schemas.js";

export async function listMemories(
  context: ToolContext,
  client: string,
  input: ListMemoriesInput,
) {
  const { projects, items, nextCursor } = await context.read((index) => {
    const allowed = readableProjects(client, index);
    return {
      projects: index.listProjects(allowed),
      ...index.list({ ...input, projects: allowed }),
    };
  });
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
