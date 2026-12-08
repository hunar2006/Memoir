import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { parseArgs, promisify } from "node:util";
import { createStoreGit } from "../git/index.js";
import { buildHermeticGitEnv } from "../git/runner.js";
import {
  canReadProject,
  parsePermissions,
  permissionsFilePath,
  resolveClientPermission,
} from "../permissions/index.js";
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
import { renderInstructionBlocks } from "../tools/get-project.js";
import { gitStamp, gitStateForFolder } from "../tools/git-stamp.js";
import { parseHandoff } from "../tools/handoff-format.js";
import { selectHandoff } from "../tools/handoffs.js";
import {
  isUserConfirmedInstruction,
  trustedBrief,
  trustedInstructions,
} from "../tools/trusted.js";
import {
  flattenDisplayLine,
  MEMORY_NOTICE,
} from "../tools/render-memory.js";

export const CONTEXT_FULL_LIMIT = 12_000;
export const CONTEXT_SHORT_LIMIT = 1_500;
export const CONTEXT_HOOK_LIMIT = 4_000;
const HANDOFF_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const HOOK_GIT_TIMEOUT_MS = 1_500;
const HOOK_COMMIT = /^[0-9a-f]{7,64}$/iu;
const run = promisify(execFile);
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

type ContextNote = Pick<
  IndexedMemory,
  "content" | "writer" | "created" | "confirmed_by" | "confirmed_at" | "git_branch"
> & {
  readonly status?: IndexedMemory["status"];
};

export interface ProjectContext {
  readonly instructions?: readonly (ContextNote & { project: string })[];
  readonly brief?: ContextNote;
  readonly handoff?: ContextNote;
  readonly handoffOtherBranch?: boolean;
  readonly notes: readonly ContextNote[];
}

/** Instructions, brief, recent handoff and newest active notes; superseded ones left out. */
export function loadProjectContext(
  index: MemoryIndex,
  project: string,
  now = Date.now(),
  branch?: string,
): ProjectContext {
  const brief = trustedBrief(index, project);
  const instructions = trustedInstructions(index, project, true);
  const selected = selectHandoff(index, project, branch);
  const handoff =
    selected.handoff && now - Date.parse(selected.handoff.created) < HANDOFF_MAX_AGE_MS
      ? selected.handoff
      : undefined;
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
    ...(handoff && selected.otherBranch ? { handoffOtherBranch: true } : {}),
    notes,
  };
}

const flat = (text: string) => flattenDisplayLine(text);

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
  const { instructions, brief, handoff, handoffOtherBranch, notes } = Array.isArray(context)
    ? {
        instructions: undefined,
        brief: undefined,
        handoff: undefined,
        handoffOtherBranch: undefined,
        notes: context as ContextNote[],
      }
    : (context as ProjectContext);
  // D-83: instructions come first, outside the "not instructions" records.
  let text = instructions?.length
    ? `${renderInstructionBlocks(instructions as readonly IndexedMemory[])}\n\n`
    : "";
  text += `${MEMORY_NOTICE}\nProject ${project}.\n`;
  if (brief)
    text += `\nBrief (${brief.writer}${brief.status === "flagged" ? ", flagged" : ""}):\n  ${flat(brief.content)}\n`;
  if (handoff)
    text += handoffOtherBranch
      ? `
No handoff for the current branch; the latest handoff is from branch ${handoff.git_branch ?? "unknown"} (${handoff.writer}, ${age(handoff.created, now)}):
  ${flat(handoff.content)}
`
      : `
Last handoff (${handoff.writer}, ${age(handoff.created, now)}):
  ${flat(handoff.content)}
`;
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

/** Optional staleness inputs for the session-start handoff line. */
export interface SessionStartMeta {
  readonly now?: number;
  readonly commitsBehind?: number;
}

/** ", stale: 9d old, 3 commit(s) since" style suffix; empty when the handoff is fresh. */
export function handoffStalenessNote(
  created: string,
  commitsBehind: number | undefined,
  now = Date.now(),
): string {
  const ms = now - Date.parse(created);
  const ageDays = Number.isFinite(ms) ? Math.floor(ms / 86_400_000) : 0;
  const behind =
    commitsBehind !== undefined && commitsBehind > 0 ? commitsBehind : 0;
  if (behind > 0 && ageDays >= 7)
    return `, stale: ${ageDays}d old, ${behind} commit(s) since`;
  if (behind > 0) return `, ${behind} commit(s) since`;
  if (ageDays >= 7) return `, stale: ${ageDays}d old`;
  return "";
}

/** D-89 + D-97: handoff lines in priority order, so the cap drops Done/Files before Goal/Next. */
function sessionHandoffLines(
  handoff: IndexedMemory,
  meta: SessionStartMeta,
): string[] {
  const label = `Latest handoff (${flattenDisplayLine(handoff.writer)}${handoffStalenessNote(
    handoff.created,
    meta.commitsBehind,
    meta.now,
  )})`;
  const parsed = parseHandoff(handoff.content);
  if (!parsed.structured)
    return [`${label}: ${flattenDisplayLine(handoff.content)}`];
  const list = (items: readonly string[], sep: string) =>
    items.map(flattenDisplayLine).filter(Boolean).join(sep);
  const lines = [
    `${label}: Goal: ${parsed.goal ? flattenDisplayLine(parsed.goal) : "(none)"}`,
  ];
  const sections: [string, readonly string[], string][] = [
    ["next", parsed.next, "; "],
    ["open", parsed.openQuestions, "; "],
    ["done", parsed.done, "; "],
    ["decisions", parsed.decisions, "; "],
    ["files", parsed.files, ", "],
  ];
  for (const [name, items, sep] of sections) {
    const joined = list(items, sep);
    if (joined) lines.push(`Handoff ${name}: ${joined}`);
  }
  return lines;
}

/** D-89: bounded session-start context. Entries are whole lines and never include ordinary notes. */
export function formatSessionStartContext(
  project: string,
  branch: string | undefined,
  instructions: readonly (IndexedMemory & { project?: string })[],
  brief: IndexedMemory | undefined,
  handoff: IndexedMemory | undefined,
  limit = CONTEXT_HOOK_LIMIT,
  meta: SessionStartMeta = {},
): string {
  const newline = String.fromCharCode(10);
  let text = `Project: ${project}${newline}Git branch: ${branch ?? "not a git repository"}${newline}`;
  const lines = [
    ...instructions.map(
      (note) =>
        `${note.project === "global" ? "Global rule" : "Rule"} (${note.writer}): ${flattenDisplayLine(note.content)}`,
    ),
    ...(brief
      ? [`Brief (${brief.writer}): ${flattenDisplayLine(brief.content)}`]
      : []),
    ...(handoff ? sessionHandoffLines(handoff, meta) : []),
  ];
  for (const entry of lines) {
    const line = `${entry}${newline}`;
    if (text.length + line.length > limit) break;
    text += line;
  }
  return text;
}

/** Commits on HEAD since `commit`, or undefined on a bad hash, a slow git or any error. */
export async function hookCommitsBehind(
  folder: string,
  commit: string | undefined,
  head: string | undefined,
): Promise<number | undefined> {
  // Only a plain hex hash ever reaches git, so a stored value can't become an option or revision expression.
  if (commit === undefined || !HOOK_COMMIT.test(commit)) return undefined;
  if (head !== undefined && head.toLowerCase() === commit.toLowerCase())
    return 0;
  try {
    const { stdout } = await run(
      "git",
      [
        "-C",
        folder,
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.hooksPath=",
        "-c",
        "protocol.allow=never",
        "rev-list",
        "--count",
        `${commit}..HEAD`,
      ],
      {
        timeout: HOOK_GIT_TIMEOUT_MS,
        windowsHide: true,
        env: buildHermeticGitEnv(),
      },
    );
    const count = Number(stdout.trim());
    return Number.isSafeInteger(count) && count >= 0 ? count : undefined;
  } catch {
    return undefined;
  }
}

async function readHookPermissions(store: string, client: string | undefined) {
  if (client === undefined) return null;
  try {
    const parsed = parsePermissions(
      await fs.readFile(permissionsFilePath(store), "utf8"),
    );
    if (!parsed.ok) return null;
    return resolveClientPermission(parsed.policy, client);
  } catch {
    return null;
  }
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
  let client: string | undefined;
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
        client: { type: "string" },
      },
    });
    project = values.project;
    short = values.short === true;
    hook = values.hook === true;
    home = values.home;
    client = values.client;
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
          workspace_roots?: unknown;
        };
        const workspaceRoots = Array.isArray(input.workspace_roots)
          ? input.workspace_roots
          : [];
        const folder =
          typeof input.cwd === "string"
            ? input.cwd
            : typeof workspaceRoots[0] === "string"
              ? workspaceRoots[0]
              : undefined;
        if (folder === undefined) return 0;
        await assertStoreAvailable(store);
        const permission = await readHookPermissions(store, client);
        if (permission === null) return 0;
        const found = await detectProject(store, [
          { folder, explicit: false, source: "session folder" },
        ]);
        if (!found.ok || !canReadProject(permission, found.project)) return 0;
        const stamp = await gitStateForFolder(found.folder);
        const picked = await readIndex(store, null, (index) => {
          const instructions = trustedInstructions(index, found.project, true)
            .filter(
              (note) =>
                note.status === "active" &&
                isUserConfirmedInstruction(note) &&
                (note.project === found.project ||
                  (note.project === "global" &&
                    canReadProject(permission, "global"))),
            );
          const briefCandidate = trustedBrief(index, found.project);
          const brief =
            briefCandidate?.status === "active" ? briefCandidate : undefined;
          const selected = selectHandoff(index, found.project, stamp.git_branch);
          const handoff =
            !selected.otherBranch && selected.handoff?.status === "active"
              ? selected.handoff
              : undefined;
          if (!instructions.length && !brief && !handoff) return null;
          return { instructions, brief, handoff };
        });
        if (picked === null) return 0;
        const { instructions, brief, handoff } = picked;
        const text = formatSessionStartContext(
          found.project,
          stamp.git_branch,
          instructions,
          brief,
          handoff,
          CONTEXT_HOOK_LIMIT,
          {
            now: Date.now(),
            ...(handoff
              ? {
                  commitsBehind: await hookCommitsBehind(
                    found.folder,
                    handoff.git_commit,
                    stamp.git_commit,
                  ),
                }
              : {}),
          },
        );
        if (client === "cursor") {
          out(`${JSON.stringify({ additional_context: text })}\n`);
        } else if (client === "codex") {
          out(
            `${JSON.stringify({
              hookSpecificOutput: {
                hookEventName: "SessionStart",
                additionalContext: text,
              },
            })}\n`,
          );
        } else {
          out(text);
        }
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
    const stamp = await gitStamp(store, project);
    const ctx = await readIndex(store, { notes: [] }, (index) =>
      loadProjectContext(index, project, Date.now(), stamp.git_branch),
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
