import type { IndexedMemory } from "../index/index.js";
import { parseSearchQuery, wordForms } from "../index/query.js";
import { canReadProject, resolveReadScope } from "../permissions/index.js";
import type { ToolContext } from "./context.js";
import { noAccessSuccess, ToolError, toolSuccess } from "./errors.js";
import { MEMORY_NOTICE, renderMemoryRecords } from "./render-memory.js";
import type { SearchMemoryInput } from "./schemas.js";

// D-107: a long hit returns the passage around its first match; `ids` returns it whole.
// Lengths count code points, like the save limits, so a cut never splits a character.
export const EXCERPT_OVER_CHARS = 800;
const EXCERPT_CHARS = 600;
const EXCERPT_LEAD_CHARS = 200;
// How far a cut may move to land on whitespace instead of inside a word.
const BOUNDARY_SLACK = 40;
const WORD = "[\\p{L}\\p{N}]";

/** Where the first query word occurs: a whole word, then one of its forms, then any substring. */
function firstMatch(content: string, query: string): number {
  const { terms, operators } = parseSearchQuery(query);
  const words = [
    ...terms,
    ...operators
      .filter(
        ({ key }) => key === "file" || key === "symbol" || key === "decision",
      )
      .map(({ value }) => value),
  ].flatMap((term) => term.match(new RegExp(`${WORD}+`, "gu")) ?? []);
  const escape = (word: string) => word.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const earliest = (pattern: (word: string) => string, from = words) =>
    Math.min(
      ...from.map((word) => {
        const at = content.search(new RegExp(pattern(escape(word)), "iu"));
        return at < 0 ? Infinity : at;
      }),
    );
  const whole = earliest((w) => `(?<!${WORD})${w}(?!${WORD})`);
  const form =
    whole === Infinity
      ? earliest(
          (w) => `(?<!${WORD})${w}(?!${WORD})`,
          words.flatMap((word) => wordForms(word)),
        )
      : whole;
  const any = form === Infinity ? earliest((w) => w) : form;
  return any === Infinity ? 0 : any;
}

/** The passage of a long note around the first query word it contains. */
export function excerpt(
  note: IndexedMemory,
  query: string,
): IndexedMemory & { excerpt_of?: number } {
  const chars = Array.from(note.content);
  if (chars.length <= EXCERPT_OVER_CHARS) return note;
  const hit = Array.from(
    note.content.slice(0, firstMatch(note.content, query)),
  ).length;
  let start = Math.max(0, hit - EXCERPT_LEAD_CHARS);
  let end = Math.min(chars.length, start + EXCERPT_CHARS);
  const space = (i: number) => /\s/u.test(chars[i] ?? "");
  if (start > 0)
    for (let i = start; i < Math.min(hit, start + BOUNDARY_SLACK); i++)
      if (space(i)) {
        start = i + 1;
        break;
      }
  if (end < chars.length)
    for (let i = end - 1; i > Math.max(hit, end - BOUNDARY_SLACK); i--)
      if (space(i)) {
        end = i;
        break;
      }
  const passage = chars.slice(start, end).join("").trim();
  return {
    ...note,
    content: `${start > 0 ? "… " : ""}${passage}${end < chars.length ? " …" : ""}`,
    excerpt_of: chars.length,
  };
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
    if (input.query !== undefined)
      throw new ToolError(
        "INVALID_INPUT",
        undefined,
        "Pass query or ids, not both.",
      );
    const ids = input.ids;
    let projects: readonly string[] | null;
    if (input.project !== undefined) {
      if (!canReadProject(permission, input.project))
        throw new ToolError("NOT_FOUND");
      projects = [input.project];
    } else {
      const scope = resolveReadScope(permission);
      if (scope.kind === "none") return noAccessSuccess(respond([], false));
      projects = scope.kind === "all" ? null : scope.projects;
    }
    // Readable projects are filtered in SQL, so a note the client cannot read is never loaded.
    const found = await context.read((index) =>
      index.findVisible(ids, projects, input.include_superseded === true),
    );
    const byId = new Map(found.map((note) => [note.id, note]));
    return respond(
      ids.flatMap((id) => byId.get(id) ?? []),
      false,
    );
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
  if (scope.kind === "none") return noAccessSuccess(respond([], false));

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
