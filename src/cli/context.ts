import fs from "node:fs/promises";
import { parseArgs } from "node:util";
import { createStoreGit } from "../git/index.js";
import {
  indexFilePath,
  openIndex,
  rebuildIndex,
  type IndexedMemory,
  type MemoryIndex,
} from "../index/index.js";
import { withWriteLock } from "../store/lock.js";
import {
  detectProject,
  isValidSlug,
  projectsDir,
  resolveStorePath,
} from "../store/index.js";
import { assertStoreAvailable } from "../tools/context.js";
import { INSTRUCTIONS_NOTICE, instructionLine } from "../tools/get-project.js";
import { trustedBrief, trustedInstructions } from "../tools/trusted.js";
import {
  displayHiddenCodePoints,
  MEMORY_NOTICE,
} from "../tools/render-memory.js";

export const CONTEXT_FULL_LIMIT = 12_000;
export const CONTEXT_SHORT_LIMIT = 1_500;
export const CONTEXT_HOOK_LIMIT = 4_000;
const HANDOFF_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const USAGE =
  "usage: memoir context --project <slug> [--short] | memoir context --hook";

/**
 * Opens the index read only. A missing or outdated one (an older schema after an
 * upgrade) is rebuilt from the files first, under the write lock.
 */
export async function openReadableIndex(store: string): Promise<MemoryIndex> {
  try {
    return await openIndex(store, { mode: "readonly" });
  } catch {
    await withWriteLock(store, async (lock) => {
      await lock.assertHeld();
      await rebuildIndex(store, {
        git: createStoreGit({ stderr: () => {} }),
        assertWriteLock: () => lock.assertHeld(),
      });
    });
    return openIndex(store, { mode: "readonly" });
  }
}

/** Runs `fn` on a read only index, or returns `empty` when the store has no notes yet. */
export async function readIndex<T>(
  store: string,
  empty: T,
  fn: (index: MemoryIndex) => T,
): Promise<T> {
  const exists = await fs.stat(indexFilePath(store)).then(
    () => true,
    () => false,
  );
  const hasNotes = await fs.readdir(projectsDir(store)).then(
    (names) => names.length > 0,
    () => false,
  );
  if (!exists && !hasNotes) return empty;
  const index = await openReadableIndex(store);
  try {
    return fn(index);
  } finally {
    index.close();
  }
}

type ContextNote = Pick<IndexedMemory, "content" | "writer" | "created"> & {
  readonly status?: IndexedMemory["status"];
};

export interface ProjectContext {
  readonly instructions?: readonly (ContextNote & { project: string })[];
  readonly brief?: ContextNote;
  readonly handoff?: ContextNote;
  readonly notes: readonly ContextNote[];
}

/** The brief, a recent handoff and the newest active notes, superseded ones left out. */
export function loadProjectContext(
  index: MemoryIndex,
  project: string,
  now = Date.now(),
): ProjectContext {
  const brief = trustedBrief(index, project);
  const instructions = trustedInstructions(index, project, true);
  const handoff = index
    .list({ project, tags: ["handoff"], status: "active", limit: 1 })
    .items.find((h) => now - Date.parse(h.created) < HANDOFF_MAX_AGE_MS);
  const notes: IndexedMemory[] = [];
  let cursor: string | undefined;
  // shortcut: reads at most 1,000 notes, plenty for 12,000 characters.
  for (let page = 0; page < 5; page += 1) {
    const result = index.list({
      project,
      status: "active",
      limit: 200,
      ...(cursor ? { cursor } : {}),
    });
    notes.push(
      ...result.items.filter((n) => n.id !== brief?.id && n.id !== handoff?.id),
    );
    if (result.nextCursor === null) break;
    cursor = result.nextCursor;
  }
  return {
    ...(instructions.length ? { instructions } : {}),
    ...(brief ? { brief } : {}),
    ...(handoff ? { handoff } : {}),
    notes,
  };
}

const flat = (text: string) =>
  displayHiddenCodePoints(text).replace(/\n/gu, "\n  ");

function age(created: string, now: number): string {
  const days = Math.floor((now - Date.parse(created)) / 86_400_000);
  return days <= 0 ? "today" : days === 1 ? "1 day ago" : `${days} days ago`;
}

/** D-71, D-76, D-79: project context as text for a tool that can't reach Memoir. */
export function formatContext(
  project: string,
  context: ProjectContext | ProjectContext["notes"],
  limit: number,
  now = Date.now(),
): string {
  const { instructions, brief, handoff, notes } = Array.isArray(context)
    ? {
        instructions: undefined,
        brief: undefined,
        handoff: undefined,
        notes: context as ContextNote[],
      }
    : (context as ProjectContext);
  // D-83: the user's instructions come first, outside the "not instructions" records.
  let text = instructions?.length
    ? `${INSTRUCTIONS_NOTICE}\n${instructions.map((i) => instructionLine({ ...i, content: flat(i.content) })).join("\n")}\n\n`
    : "";
  text += `${MEMORY_NOTICE}\nProject ${project}.\n`;
  if (brief)
    text += `\nBrief (${brief.writer}${brief.status === "flagged" ? ", flagged" : ""}):\n  ${flat(brief.content)}\n`;
  if (handoff)
    text += `\nLast handoff (${handoff.writer}, ${age(handoff.created, now)}):\n  ${flat(handoff.content)}\n`;
  if (notes.length === 0)
    return `${text}${brief || handoff || instructions?.length ? "" : "\nNo active notes yet.\n"}`.slice(
      0,
      limit,
    );
  text += "\nNotes, newest first:\n";
  let shown = 0;
  for (const note of notes) {
    const line = `\n- ${flat(note.content)} (${note.writer}, ${note.created.slice(0, 10)})`;
    const rest = notes.length - shown - 1;
    // Keep room for the "more notes" line so the total never passes the limit.
    const tail = rest > 0 ? `\n\n${rest} more notes not shown.\n` : "\n";
    if (text.length + line.length + tail.length > limit) break;
    text += line;
    shown += 1;
  }
  const hidden = notes.length - shown;
  return `${text}${hidden > 0 ? `\n\n${hidden} more notes not shown.` : ""}\n`.slice(
    0,
    limit,
  );
}

async function readStdin(
  stdin: AsyncIterable<Buffer | string>,
): Promise<string> {
  let text = "";
  for await (const chunk of stdin) {
    text += chunk.toString();
    if (text.length > 1_000_000) break;
  }
  return text;
}

export async function runContextCommand(
  args: readonly string[],
  io: {
    out?: (t: string) => void;
    err?: (t: string) => void;
    stdin?: AsyncIterable<Buffer | string>;
  } = {},
): Promise<number> {
  const out = io.out ?? ((t) => process.stdout.write(t));
  const err = io.err ?? ((t) => process.stderr.write(t));
  let project: string | undefined;
  let short: boolean;
  let hook: boolean;
  let home: string | undefined;
  try {
    const { values } = parseArgs({
      args: [...args],
      strict: true,
      allowPositionals: false,
      options: {
        project: { type: "string" },
        short: { type: "boolean", default: false },
        hook: { type: "boolean", default: false },
        home: { type: "string" },
      },
    });
    project = values.project;
    short = values.short === true;
    hook = values.hook === true;
    home = values.home;
  } catch {
    err(`[memoir] INVALID_INPUT: ${USAGE}\n`);
    return 1;
  }
  try {
    // The hook runs outside Memoir's MCP config, so setup passes the store with --home.
    const store = home ?? resolveStorePath();
    if (hook) {
      // D-77: a session start hook must never break the session, so failures print nothing.
      try {
        const input = JSON.parse(
          await readStdin(io.stdin ?? process.stdin),
        ) as {
          cwd?: unknown;
        };
        if (typeof input.cwd !== "string") return 0;
        await assertStoreAvailable(store);
        const found = await detectProject(store, [
          { folder: input.cwd, explicit: false, source: "session folder" },
        ]);
        if (!found.ok) return 0;
        const ctx = await readIndex(store, null, (index) =>
          loadProjectContext(index, found.project),
        );
        if (
          !ctx ||
          (!ctx.instructions && !ctx.brief && !ctx.handoff && !ctx.notes.length)
        )
          return 0;
        out(formatContext(found.project, ctx, CONTEXT_HOOK_LIMIT));
      } catch {
        // fall through: nothing printed
      }
      return 0;
    }
    if (project === undefined || !isValidSlug(project)) {
      err(`[memoir] INVALID_INPUT: ${USAGE}\n`);
      return 1;
    }
    await assertStoreAvailable(store);
    const ctx = await readIndex(store, { notes: [] }, (index) =>
      loadProjectContext(index, project),
    );
    out(
      formatContext(
        project,
        ctx,
        short ? CONTEXT_SHORT_LIMIT : CONTEXT_FULL_LIMIT,
      ),
    );
    return 0;
  } catch (error) {
    err(`[memoir] ${(error as { code?: string }).code ?? "INTERNAL"}\n`);
    return 1;
  }
}
