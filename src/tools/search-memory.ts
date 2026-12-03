import { readableProjects, type ToolContext } from "./context.js";
import { toolSuccess } from "./errors.js";
import { MEMORY_NOTICE, renderMemoryRecords } from "./render-memory.js";
import type { SearchMemoryInput } from "./schemas.js";

export async function searchMemory(
  context: ToolContext,
  client: string,
  input: SearchMemoryInput,
) {
  const result = await context.read((index) =>
    index.search({ ...input, projects: readableProjects(client, index) }),
  );
  return toolSuccess(renderMemoryRecords(result.results), {
    notice: MEMORY_NOTICE,
    ...result,
  });
}
