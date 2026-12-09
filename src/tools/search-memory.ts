import type { IndexedMemory } from "../index/index.js";
import { canReadProject, resolveReadScope } from "../permissions/index.js";
import type { ToolContext } from "./context.js";
import { ToolError, toolSuccess } from "./errors.js";
import { MEMORY_NOTICE, renderMemoryRecords } from "./render-memory.js";
import type { SearchMemoryInput } from "./schemas.js";

// D-107: a long hit returns the passage around its first match; `ids` returns it whole.
export const EXCERPT_OVER_CHARS = 800;
const EXCERPT_CHARS = 600;
const EXCERPT_LEAD_CHARS = 200;

/** The passage of a long note around the first query term it contains. */
export function excerpt(
  note: IndexedMemory,
  query: string,
): IndexedMemory & { excerpt_of?: number } {
  const { content } = note;
  if (content.length <= EXCERPT_OVER_CHARS) return note;
  const lower = content.toLowerCase();
  const hits = (query.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? [])
    .map((term) => lower.indexOf(term))
    .filter((at) => at >= 0);
  const at = hits.length ? Math.min(...hits) : 0;
  let start = Math.max(0, at - EXCERPT_LEAD_CHARS);
  let end = Math.min(content.length, start + EXCERPT_CHARS);
  // Cut on word boundaries so no word is split.
  if (start > 0) start = content.indexOf(" ", start) + 1 || start;
  if (end < content.length) end = content.lastIndexOf(" ", end) || end;
  const passage = `${start > 0 ? "… " : ""}${content.slice(start, end).trim()}${end < content.length ? " …" : ""}`;
  return { ...note, content: passage, excerpt_of: content.length };
}

function respond(
  results: readonly (IndexedMemory & { excerpt_of?: number })[],
  truncated: boolean,
) {
  return toolSuccess(renderMemoryRecords(results), {
    notice: MEMORY_NOTICE,
    results,
    truncated,
  });
}

export async function searchMemory(
  context: ToolContext,
  client: string,
  input: SearchMemoryInput,
) {
  const permission = await context.loadClientPermission(client);

  if (input.ids !== undefined) {
    const ids = input.ids;
    // Same visibility as search: readable projects only (held notes are never indexed).
    const notes = await context.read((index) =>
      ids
        .map((id) => index.getById(id))
        .filter(
          (note): note is IndexedMemory =>
            note !== null &&
            canReadProject(permission, note.project) &&
            (input.project === undefined || note.project === input.project),
        ),
    );
    return respond(notes, false);
  }

  const query = input.query;
  if (query === undefined)
    throw new ToolError("INVALID_INPUT", undefined, "Pass query or ids.");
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
        query,
        includeSuperseded: input.include_superseded,
        projects: [project],
      });
    });
    return respond(
      result.results.map((note) => excerpt(note, query)),
      result.truncated,
    );
  }

  const scope = resolveReadScope(permission);
  if (scope.kind === "none") return respond([], false);

  const result = await context.read((index) =>
    index.search(
      scope.kind === "all"
        ? { ...input, query, includeSuperseded: input.include_superseded }
        : {
            ...input,
            query,
            includeSuperseded: input.include_superseded,
            projects: scope.projects,
          },
    ),
  );
  return respond(
    result.results.map((note) => excerpt(note, query)),
    result.truncated,
  );
}
