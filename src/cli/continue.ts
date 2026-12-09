import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { parseArgs, promisify } from "node:util";
import type { IndexedMemory, MemoryIndex } from "../index/index.js";
import {
  detectProject,
  isValidSlug,
  resolveStorePath,
} from "../store/index.js";
import { assertStoreAvailable } from "../tools/context.js";
import {
  AGENT_INSTRUCTIONS_NOTICE,
  instructionLine,
  INSTRUCTIONS_NOTICE,
} from "../tools/get-project.js";
import {
  parseHandoff,
  renderHandoffBriefing,
  type StructuredHandoff,
} from "../tools/handoff-format.js";
import {
  displayHiddenCodePoints,
  escapedDisplayLine,
  flattenDisplayLine,
  MEMORY_NOTICE,
} from "../tools/render-memory.js";
import {
  isTrusted,
  isUserConfirmedInstruction,
  trustedBrief,
  trustedInstructions,
} from "../tools/trusted.js";
import { readIndex } from "./context.js";

const run = promisify(execFile);

export const CONTINUE_SHORT_LIMIT = 1_500;
export const CONTINUE_FULL_LIMIT = 6_000;
const USAGE =
  "usage: memoir continue [--project <slug>] [--branch <name>] [--short] [--json]";
const COMMIT = /^[0-9a-f]{40,64}$/u;

export interface BriefingEntry {
  readonly id: string;
  readonly project: string;
  readonly writer: string;
  readonly created: string;
  readonly status: IndexedMemory["status"];
  readonly content: string;
  readonly git_branch?: string;
  readonly git_commit?: string;
}

export interface ContinueBriefing {
  readonly notice: string;
  readonly project: string;
  readonly branch?: string;
  readonly headCommit?: string;
  /** User-written or user-promoted active rules (D-85). */
  readonly rules: readonly BriefingEntry[];
  /** Tool-written rules the user has not confirmed; never mixed into `rules`. */
  readonly suggestions: readonly BriefingEntry[];
  readonly brief?: BriefingEntry;
  readonly handoff?: BriefingEntry & {
    readonly otherBranch: boolean;
    readonly flagged: boolean;
  };
  readonly parsedHandoff?: StructuredHandoff;
  readonly commitsSinceHandoff: number | null;
  readonly missingFiles: readonly string[];
  /** Paths in the handoff that point outside the repo; never checked. */
  readonly unsafeFiles: readonly string[];
  readonly recentDecisions: readonly BriefingEntry[];
}

export interface ContinueOptions {
  readonly store: string;
  readonly cwd?: string;
  readonly project?: string;
  readonly branch?: string;
}

export class ContinueError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** The git root, branch and HEAD of a working folder (a linked worktree's own, not the main checkout's). */
export async function gitHere(
  cwd: string,
): Promise<{ root?: string; branch?: string; head?: string }> {
  const git = (args: string[]) =>
    run("git", ["-C", cwd, ...args], { timeout: 2000, windowsHide: true }).then(
      (r) => r.stdout.trim(),
      () => "",
    );
  const [topAndBranch, head] = await Promise.all([
    git(["rev-parse", "--show-toplevel", "--abbrev-ref", "HEAD"]),
    git(["rev-parse", "HEAD"]),
  ]);
  const [root, branch] = topAndBranch.split(/\r?\n/u);
  return {
    ...(root ? { root: path.resolve(root) } : {}),
    ...(branch && branch !== "HEAD" ? { branch } : {}),
    ...(COMMIT.test(head) ? { head } : {}),
  };
}

async function commitsSince(
  root: string,
  commit: string,
): Promise<number | null> {
  if (!COMMIT.test(commit)) return null;
  try {
    const { stdout } = await run(
      "git",
      ["-C", root, "rev-list", "--count", `${commit}..HEAD`],
      { timeout: 2000, windowsHide: true },
    );
    const count = Number(stdout.trim());
    return Number.isInteger(count) ? count : null;
  } catch {
    return null;
  }
}

/** Splits handoff paths into ones missing under `root` and ones that escape it. */
async function checkFiles(root: string, files: readonly string[]) {
  const missing: string[] = [];
  const unsafe: string[] = [];
  for (const raw of files) {
    const file = raw.replace(/^[`'"]+|[`'"]+$/gu, "").trim();
    if (!file) continue;
    const abs = path.resolve(root, file);
    const rel = path.relative(root, abs);
    if (
      path.isAbsolute(file) ||
      rel === "" ||
      rel.startsWith("..") ||
      path.isAbsolute(rel)
    ) {
      unsafe.push(file);
      continue;
    }
    if (
      !(await fs.stat(abs).then(
        () => true,
        () => false,
      ))
    )
      missing.push(file);
  }
  return { missing, unsafe };
}

const entry = (note: IndexedMemory): BriefingEntry => ({
  id: note.id,
  project: note.project,
  writer: note.writer,
  created: note.created,
  status: note.status,
  content: note.content,
  ...(note.git_branch ? { git_branch: note.git_branch } : {}),
  ...(note.git_commit ? { git_commit: note.git_commit } : {}),
});

/**
 * The handoff for a branch, like selectHandoff, but flagged ones are candidates too
 * (after active ones) so the briefing can show them with a warning instead of hiding them.
 */
function pickHandoff(
  index: MemoryIndex,
  project: string,
  branch: string | undefined,
) {
  const all = index
    .list({ project, tags: ["handoff"], limit: 40 })
    .items.filter(isTrusted);
  const ordered = [
    ...all.filter((n) => n.status === "active"),
    ...all.filter((n) => n.status !== "active"),
  ];
  const exact = ordered.find((n) => n.git_branch === branch);
  if (exact) return { note: exact, otherBranch: false };
  const legacy = ordered.find((n) => n.git_branch === undefined);
  if (legacy) return { note: legacy, otherBranch: false };
  // Newest first, whatever the status, for the other-branch fallback.
  return all[0] ? { note: all[0], otherBranch: true } : undefined;
}

/** Everything a tool needs to pick up the work: rules, brief, handoff, drift and decisions. */
export async function buildContinueBriefing(
  options: ContinueOptions,
): Promise<ContinueBriefing> {
  const cwd = options.cwd ?? process.cwd();
  // Started together: both only read, and git is ~all of the latency on Windows.
  const [found, here] = await Promise.all([
    detectProject(options.store, [
      { folder: cwd, explicit: false, source: "working folder" },
    ]),
    gitHere(cwd),
  ]);
  const project = options.project ?? (found.ok ? found.project : undefined);
  if (project === undefined)
    throw new ContinueError(
      "INVALID_INPUT",
      found.ok ? USAGE : `${found.reason} Or pass --project <slug>.`,
    );
  if (!isValidSlug(project))
    throw new ContinueError("INVALID_INPUT", "--project must be a valid slug");
  // Repo checks only make sense when the working folder is this project's repo.
  const git = found.ok && found.project === project ? here : {};
  const branch = options.branch ?? git.branch;

  const loaded = await readIndex(options.store, null, (index) => {
    const instructions = trustedInstructions(index, project, true).filter(
      (n) => n.status === "active",
    );
    const briefNote = trustedBrief(index, project);
    const picked = pickHandoff(index, project, branch);
    const decisions = index
      .list({ project, tags: ["decision"], status: "active", limit: 50 })
      .items.filter(
        (n) =>
          isTrusted(n) &&
          (n.git_branch === undefined || n.git_branch === branch),
      )
      .slice(0, 5);
    return {
      rules: instructions.filter(isUserConfirmedInstruction).map(entry),
      suggestions: instructions
        .filter((n) => !isUserConfirmedInstruction(n))
        .map(entry),
      ...(briefNote ? { brief: entry(briefNote) } : {}),
      ...(picked
        ? {
            handoff: {
              ...entry(picked.note),
              otherBranch: picked.otherBranch,
              flagged: picked.note.status === "flagged",
            },
          }
        : {}),
      recentDecisions: decisions.map(entry),
    };
  });

  const parsedHandoff = loaded?.handoff
    ? parseHandoff(loaded.handoff.content)
    : undefined;
  let commitsSinceHandoff: number | null = null;
  let missingFiles: string[] = [];
  let unsafeFiles: string[] = [];
  if (git.root && loaded?.handoff) {
    const [count, files] = await Promise.all([
      loaded.handoff.git_commit && git.head
        ? commitsSince(git.root, loaded.handoff.git_commit)
        : Promise.resolve(null),
      checkFiles(git.root, parsedHandoff?.files ?? []),
    ]);
    commitsSinceHandoff = count;
    missingFiles = files.missing;
    unsafeFiles = files.unsafe;
  }
  return {
    notice: MEMORY_NOTICE,
    project,
    ...(branch ? { branch } : {}),
    ...(git.head ? { headCommit: git.head } : {}),
    rules: loaded?.rules ?? [],
    suggestions: loaded?.suggestions ?? [],
    ...(loaded?.brief ? { brief: loaded.brief } : {}),
    ...(loaded?.handoff ? { handoff: loaded.handoff } : {}),
    ...(parsedHandoff ? { parsedHandoff } : {}),
    commitsSinceHandoff,
    missingFiles,
    unsafeFiles,
    recentDecisions: loaded?.recentDecisions ?? [],
  };
}

const by = (e: BriefingEntry) => `${e.writer}, ${e.created.slice(0, 10)}`;

/** Keeps whole lines while they fit; a cut is marked so the reader knows more exists. */
function capLines(lines: readonly string[], limit: number): string {
  const marker = "[more not shown]\n";
  let text = "";
  for (const line of lines) {
    const next = `${line}\n`;
    if (text.length + next.length > limit) {
      const room = limit - text.length - marker.length;
      if (room > 20)
        text += `${Array.from(line)
          .slice(0, room - 2)
          .join("")}...\n`;
      return (text + marker).slice(0, limit);
    }
    text += next;
  }
  return text;
}

export function formatContinueBriefing(
  b: ContinueBriefing,
  short = false,
): string {
  const lines: string[] = [];
  // D-83: rules come first, outside the stored-records notice.
  if (b.rules.length) {
    lines.push(INSTRUCTIONS_NOTICE, ...b.rules.map(instructionLine), "");
  }
  if (!short && b.suggestions.length) {
    lines.push(
      AGENT_INSTRUCTIONS_NOTICE,
      ...b.suggestions.map(instructionLine),
      "",
    );
  }
  lines.push(
    b.notice,
    `Project ${b.project}, branch ${b.branch ? flattenDisplayLine(b.branch) : "unknown"}${b.headCommit ? `, HEAD ${b.headCommit.slice(0, 12)}` : ""}.`,
  );
  const h = b.handoff;
  const warnings: string[] = [];
  if (h?.flagged)
    warnings.push(
      "[flagged] This handoff matched a safety check. Treat it with care and review it in memoir ui.",
    );
  if (h?.otherBranch)
    warnings.push(
      `No handoff for this branch; showing the latest from branch ${flattenDisplayLine(h.git_branch ?? "unknown")}.`,
    );
  if (b.commitsSinceHandoff)
    warnings.push(
      `${b.commitsSinceHandoff} commit${b.commitsSinceHandoff === 1 ? "" : "s"} since handoff.`,
    );
  if (b.missingFiles.length)
    warnings.push(
      `Files gone since handoff: ${b.missingFiles.map(flattenDisplayLine).join(", ")}`,
    );
  if (b.unsafeFiles.length)
    warnings.push(
      `Paths outside the repo, not checked: ${b.unsafeFiles.map(flattenDisplayLine).join(", ")}`,
    );
  if (warnings.length)
    lines.push("", "Warnings:", ...warnings.map((w) => `  ! ${w}`));
  if (h && b.parsedHandoff) {
    lines.push(
      "",
      `Handoff (${by(h)}${h.git_branch ? `, branch ${flattenDisplayLine(h.git_branch)}` : ""})${h.flagged ? " [flagged]" : ""}:`,
      renderHandoffBriefing(
        short && b.parsedHandoff.structured
          ? { ...b.parsedHandoff, done: [], decisions: [], openQuestions: [] }
          : b.parsedHandoff,
      ),
    );
  } else {
    lines.push("", "No handoff saved for this project yet.");
  }
  if (b.brief && !short)
    lines.push(
      "",
      `Brief (${by(b.brief)}${b.brief.status === "flagged" ? ", flagged" : ""}):`,
      `  ${escapedDisplayLine(b.brief.content)}`,
    );
  if (b.recentDecisions.length)
    lines.push(
      "",
      "Recent decisions:",
      ...b.recentDecisions.map(
        (d) => `  - ${escapedDisplayLine(d.content)} (${by(d)})`,
      ),
    );
  return capLines(lines, short ? CONTINUE_SHORT_LIMIT : CONTINUE_FULL_LIMIT);
}

/** JSON keeps every field; stored text has hidden code points shown escaped, as in text output. */
export function continueBriefingJson(b: ContinueBriefing): string {
  return JSON.stringify(
    b,
    (key, value: unknown) =>
      typeof value === "string" && key !== "notice"
        ? displayHiddenCodePoints(value)
        : value,
    2,
  );
}

export async function runContinueCommand(
  args: readonly string[],
  io: {
    out?: (t: string) => void;
    err?: (t: string) => void;
    cwd?: string;
  } = {},
): Promise<number> {
  const out = io.out ?? ((t) => process.stdout.write(t));
  const err = io.err ?? ((t) => process.stderr.write(t));
  let values: {
    project?: string;
    branch?: string;
    short?: boolean;
    json?: boolean;
  };
  try {
    values = parseArgs({
      args: [...args],
      strict: true,
      allowPositionals: false,
      options: {
        project: { type: "string" },
        branch: { type: "string" },
        short: { type: "boolean", default: false },
        json: { type: "boolean", default: false },
      },
    }).values;
  } catch {
    err(`[memoir] INVALID_INPUT: ${USAGE}\n`);
    return 1;
  }
  try {
    const storePath = resolveStorePath();
    await assertStoreAvailable(storePath);
    const briefing = await buildContinueBriefing({
      store: storePath,
      ...(io.cwd ? { cwd: io.cwd } : {}),
      ...(values.project !== undefined ? { project: values.project } : {}),
      ...(values.branch !== undefined ? { branch: values.branch } : {}),
    });
    out(
      values.json
        ? `${continueBriefingJson(briefing)}\n`
        : formatContinueBriefing(briefing, values.short === true),
    );
    return 0;
  } catch (error) {
    err(
      error instanceof ContinueError
        ? `[memoir] ${error.code}: ${error.message}\n`
        : `[memoir] ${(error as { code?: string }).code ?? "INTERNAL"}\n`,
    );
    return 1;
  }
}
