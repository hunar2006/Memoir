import { currentT3Thread } from "../store/t3-code.js";
import { previousHandoff } from "../tools/handoffs.js";
import { execFile } from "node:child_process";
import { parseArgs, promisify } from "node:util";
import { createStoreGit } from "../git/index.js";
import { resolveGitExecutable } from "../git/runner.js";
import {
  importFailureLine,
  refusalReason,
  runImport,
} from "../importers/run.js";
import {
  detectProject,
  isValidSlug,
  resolveStorePath,
} from "../store/index.js";
import { assertStoreAvailable } from "../tools/context.js";
import { formatStructuredHandoff } from "../tools/handoff-format.js";
import { readIndex } from "./context.js";
import { gitHere } from "./continue.js";

const run = promisify(execFile);
const USAGE =
  'usage: memoir handoff "<goal>" [--project <slug>] [--done "<item>"]... [--decision "<item>"]... [--file "<path>"]... [--next "<step>"]... [--open "<question>"]... [--from-git]';
const MAX_GIT_FILES = 15;

/** Up to 15 repo-relative paths changed in the working tree or the last commit. */
async function changedFiles(root: string): Promise<string[]> {
  const executable = await resolveGitExecutable(root);
  if (executable === undefined) return [];
  // Keeps the user's own Git settings: global ignores and line endings decide what changed.
  const git = (args: string[]) =>
    run(executable, ["-C", root, "-c", "core.fsmonitor=false", ...args], {
      timeout: 3000,
      windowsHide: true,
    }).then(
      (r) => r.stdout.split(/\r?\n/u),
      () => [] as string[],
    );
  const [status, last] = await Promise.all([
    git(["status", "--porcelain"]),
    git(["diff", "--name-only", "HEAD~1..HEAD"]),
  ]);
  const paths = [
    // "XY path" or "XY old -> new"; quoted (unusual) names are skipped.
    ...status.map((line) => line.slice(3).split(" -> ").pop()!.trim()),
    ...last.map((line) => line.trim()),
  ].filter((p) => p && !p.startsWith('"'));
  return [...new Set(paths)].slice(0, MAX_GIT_FILES);
}

/** D-87: save a structured handoff as the user, replacing the same branch's previous one. */
export async function runHandoffCommand(
  args: readonly string[],
  io: {
    out?: (t: string) => void;
    err?: (t: string) => void;
    cwd?: string;
  } = {},
): Promise<number> {
  const out = io.out ?? ((t) => process.stdout.write(t));
  const err = io.err ?? ((t) => process.stderr.write(t));
  const cwd = io.cwd ?? process.cwd();
  let goal: string | undefined;
  let v: {
    project?: string;
    done?: string[];
    decision?: string[];
    file?: string[];
    next?: string[];
    open?: string[];
    "from-git"?: boolean;
  } = {};
  try {
    const parsed = parseArgs({
      args: [...args],
      strict: true,
      allowPositionals: true,
      options: {
        project: { type: "string" },
        done: { type: "string", multiple: true },
        decision: { type: "string", multiple: true },
        file: { type: "string", multiple: true },
        next: { type: "string", multiple: true },
        open: { type: "string", multiple: true },
        "from-git": { type: "boolean", default: false },
      },
    });
    if (parsed.positionals.length === 1) goal = parsed.positionals[0];
    v = parsed.values;
  } catch {
    // fall through to the usage error below
  }
  if (goal === undefined || goal.trim() === "") {
    err(`[memoir] INVALID_INPUT: ${USAGE}\n`);
    return 1;
  }
  try {
    const store = resolveStorePath();
    await assertStoreAvailable(store);
    const found = await detectProject(store, [
      { folder: cwd, explicit: false, source: "working folder" },
    ]);
    const project = v.project ?? (found.ok ? found.project : undefined);
    if (project === undefined || !isValidSlug(project)) {
      err(
        `[memoir] INVALID_INPUT: ${found.ok || v.project !== undefined ? USAGE : `${found.reason} Or pass --project <slug>.`}\n`,
      );
      return 1;
    }
    const git = found.ok && found.project === project ? await gitHere(cwd) : {};
    const files = [...(v.file ?? [])];
    if (v["from-git"] && git.root)
      for (const f of await changedFiles(git.root))
        if (!files.includes(f)) files.push(f);
    const text = formatStructuredHandoff({
      goal,
      done: v.done ?? [],
      decisions: v.decision ?? [],
      files,
      next: v.next ?? [],
      openQuestions: v.open ?? [],
    });
    const previous = await readIndex(store, [], (index) => {
      const note = previousHandoff(index, project, git.branch);
      return note ? [note.id] : [];
    });
    const counts = await runImport({
      store,
      project,
      importer: "user",
      items: [
        {
          text,
          tags: ["handoff"],
          supersedes: previous,
          ...(git.branch ? { git_branch: git.branch } : {}),
          ...(git.head ? { git_commit: git.head } : {}),
          ...currentT3Thread(),
        },
      ],
      dryRun: false,
      git: createStoreGit({ stderr: (line) => err(line) }),
      out: () => {},
    });
    if (counts.active || counts.flagged)
      out(
        `Saved the handoff for ${project}${git.branch ? ` on branch ${git.branch}` : ""}` +
          `${previous.length ? ", replacing the previous one" : ""}` +
          `${counts.flagged ? ", flagged since a safety check matched. Check it in memoir ui" : ""}.\n`,
      );
    else if (counts.duplicate)
      out(`That handoff is already saved in ${project}.\n`);
    else {
      err(`[memoir] Not saved: ${refusalReason({ text })}.\n`);
      return 1;
    }
    return 0;
  } catch (error) {
    err(importFailureLine(error));
    return 1;
  }
}
