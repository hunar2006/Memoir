import { readableProjects, type ToolContext } from "./context.js";
import { toToolSuccessResult, type ToolCallResponse } from "./errors.js";
import {
  MEMORY_NOTICE,
  buildMemoryPreview,
  renderMemoryRecords,
} from "./render-memory.js";
import {
  LIST_MEMORIES_LIMIT_DEFAULT,
  LIST_MEMORIES_LIMIT_MAX,
  type ListMemoriesInput,
  type ListMemoriesOutput,
  type ListMemoryItem,
} from "./schemas.js";

export async function handleListMemories(
  context: ToolContext,
  clientId: string,
  input: ListMemoriesInput,
): Promise<ToolCallResponse> {
  const limit = Math.min(
    input.limit ?? LIST_MEMORIES_LIMIT_DEFAULT,
    LIST_MEMORIES_LIMIT_MAX,
  );

  const { projects, listResult } = await context.withReadIndex((index) => {
    const allowedProjects = readableProjects(clientId, index);
    const listedProjects = index.listProjects(allowedProjects);
    const listed = index.list({
      project: input.project,
      projects: allowedProjects,
      tags: input.tags,
      writer: input.writer,
      status: input.status,
      limit,
      cursor: input.cursor,
    });
    return { projects: listedProjects, listResult: listed };
  });

  const items: ListMemoryItem[] = listResult.items.map((item) => ({
    id: item.id,
    project: item.project,
    tags: item.tags,
    writer: item.writer,
    created: item.created,
    status: item.status,
    flags: item.flags,
    preview: buildMemoryPreview(item.content),
  }));

  const output: ListMemoriesOutput = {
    notice: MEMORY_NOTICE,
    projects,
    items,
    next_cursor: listResult.nextCursor,
  };

  const renderedText = renderMemoryRecords(
    items.map((item) => ({
      id: item.id,
      project: item.project,
      writer: item.writer,
      created: item.created,
      status: item.status,
      flags: item.flags,
      content: item.preview,
    })),
  );

  context.logEvent("list_memories", {
    writer: clientId,
    count: output.items.length,
    projects: output.projects.length,
  });

  return toToolSuccessResult(renderedText, output);
}
