import { readableProjects, type ToolContext } from "./context.js";
import { toToolSuccessResult, type ToolCallResponse } from "./errors.js";
import { MEMORY_NOTICE, renderMemoryRecords } from "./render-memory.js";
import {
  SEARCH_LIMIT_DEFAULT,
  SEARCH_LIMIT_MAX,
  type SearchMemoryInput,
  type SearchMemoryOutput,
} from "./schemas.js";

export async function handleSearchMemory(
  context: ToolContext,
  clientId: string,
  input: SearchMemoryInput,
): Promise<ToolCallResponse> {
  const limit = Math.min(input.limit ?? SEARCH_LIMIT_DEFAULT, SEARCH_LIMIT_MAX);

  const searchResult = await context.withReadIndex((index) => {
    const allowedProjects = readableProjects(clientId, index);
    return index.search({
      query: input.query,
      project: input.project,
      projects: allowedProjects,
      tags: input.tags,
      limit,
    });
  });

  const output: SearchMemoryOutput = {
    notice: MEMORY_NOTICE,
    results: searchResult.results,
    truncated: searchResult.truncated,
  };

  context.logEvent("search_memory", {
    writer: clientId,
    count: output.results.length,
    truncated: output.truncated ? 1 : 0,
  });

  return toToolSuccessResult(renderMemoryRecords(output.results), output);
}
