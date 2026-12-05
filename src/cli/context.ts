import fs from "node:fs/promises";
import { parseArgs } from "node:util";
import { indexFilePath, openIndex } from "../index/index.js";
import { isValidSlug, resolveStorePath } from "../store/index.js";
import { assertStoreAvailable } from "../tools/context.js";
import {
  displayHiddenCodePoints,
  MEMORY_NOTICE,
} from "../tools/render-memory.js";

export const CONTEXT_FULL_LIMIT = 12_000;
export const CONTEXT_SHORT_LIMIT = 1_500;
const USAGE = "usage: memoir context --project <slug> [--short]";

/** D-71: a project's active notes as text to paste into a tool that can't reach Memoir. */
export function formatContext(
  project: string,
  notes: readonly { content: string; writer: string; created: string }[],
  limit: number,
): string {
  const head = `${MEMORY_NOTICE}\nProject ${project}, active notes, newest first.\n`;
  if (notes.length === 0) return `${head}\nNo active notes yet.\n`;
  let text = head;
  let shown = 0;
  for (const note of notes) {
    const body = displayHiddenCodePoints(note.content).replace(/\n/gu, "\n  ");
    const line = `\n- ${body} (${note.writer}, ${note.created.slice(0, 10)})`;
    const rest = notes.length - shown - 1;
    // Keep room for the "more notes" line so the total never passes the limit.
    const tail = rest > 0 ? `\n\n${rest} more notes not shown.\n` : "\n";
    if (text.length + line.length + tail.length > limit) break;
    text += line;
    shown += 1;
  }
  const hidden = notes.length - shown;
  return `${text}${hidden > 0 ? `\n\n${hidden} more notes not shown.` : ""}\n`;
}

export async function runContextCommand(
  args: readonly string[],
  io: { out?: (t: string) => void; err?: (t: string) => void } = {},
): Promise<number> {
  const out = io.out ?? ((t) => process.stdout.write(t));
  const err = io.err ?? ((t) => process.stderr.write(t));
  let project: string | undefined;
  let short: boolean;
  try {
    const { values } = parseArgs({
      args: [...args],
      strict: true,
      allowPositionals: false,
      options: {
        project: { type: "string" },
        short: { type: "boolean", default: false },
      },
    });
    project = values.project;
    short = values.short === true;
  } catch {
    err(`[memoir] INVALID_INPUT: ${USAGE}\n`);
    return 1;
  }
  if (project === undefined || !isValidSlug(project)) {
    err(`[memoir] INVALID_INPUT: ${USAGE}\n`);
    return 1;
  }
  try {
    const store = resolveStorePath();
    await assertStoreAvailable(store);
    const hasIndex = await fs.stat(indexFilePath(store)).then(
      () => true,
      () => false,
    );
    const notes = [];
    if (hasIndex) {
      const index = await openIndex(store, { mode: "readonly" });
      try {
        let cursor: string | undefined;
        // shortcut: reads at most 1,000 notes, plenty for 12,000 characters.
        for (let page = 0; page < 5; page += 1) {
          const result = index.list({
            project,
            status: "active",
            limit: 200,
            ...(cursor ? { cursor } : {}),
          });
          notes.push(...result.items);
          if (result.nextCursor === null) break;
          cursor = result.nextCursor;
        }
      } finally {
        index.close();
      }
    }
    out(
      formatContext(
        project,
        notes,
        short ? CONTEXT_SHORT_LIMIT : CONTEXT_FULL_LIMIT,
      ),
    );
    return 0;
  } catch (error) {
    err(`[memoir] ${(error as { code?: string }).code ?? "INTERNAL"}\n`);
    return 1;
  }
}
