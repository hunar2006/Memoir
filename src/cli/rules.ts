import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { parseArgs, promisify } from "node:util";
import { createStoreGit } from "../git/index.js";
import type { IndexedMemory } from "../index/index.js";
import { importFailureLine, runImport } from "../importers/run.js";
import {
  isValidSlug,
  resolveStorePath,
  writeFileAtomic,
} from "../store/index.js";
import { assertStoreAvailable } from "../tools/context.js";
import { cliFailure } from "../tools/errors.js";
import { displayHiddenCodePoints } from "../tools/render-memory.js";
import {
  isUserConfirmedInstruction,
  trustedBrief,
  trustedInstructions,
} from "../tools/trusted.js";
import { readIndex } from "./context.js";

const run = promisify(execFile);
export const MARK_START = "<!-- memoir:start -->";
export const MARK_END = "<!-- memoir:end -->";
export const EXPORT_LIMIT = 12_000;

/** D-81: rule files read by other tools, relative to a repo folder. */
export const RULE_FILES = [
  "AGENTS.md",
  "CLAUDE.md",
  "CLAUDE.local.md",
  "GEMINI.md",
  ".github/copilot-instructions.md",
  ".clinerules",
  ".rules",
];

type Out = { out?: (t: string) => void; err?: (t: string) => void };
const writers = (io: Out) => ({
  out: io.out ?? ((t: string) => process.stdout.write(t)),
  err: io.err ?? ((t: string) => process.stderr.write(t)),
});

const flat = (text: string) =>
  displayHiddenCodePoints(text).replace(/\s*\n\s*/gu, " ");

/** The marker block: brief, instructions, then notes, never past EXPORT_LIMIT characters. */
export function exportBlock(
  project: string,
  brief: string | undefined,
  notes: readonly string[],
  instructions: readonly string[] = [],
): string {
  let body = `${MARK_START}\n## Memoir: ${project}\n\nFrom Memoir, the user's shared memory. Kept up to date with memoir export.\n`;
  if (brief) body += `\n${flat(brief)}\n`;
  if (instructions.length)
    body += `\n### Instructions\n\n${instructions.map((i) => `- ${flat(i)}`).join("\n")}\n`;
  if (notes.length) body += "\n### Notes\n";
  const end = `${MARK_END}\n`;
  let shown = 0;
  let lines = "";
  for (const note of notes) {
    const line = `\n- ${flat(note)}`;
    const more = `\n\n${notes.length - shown - 1} more notes are in Memoir.\n`;
    if (
      body.length + lines.length + line.length + more.length + end.length >
      EXPORT_LIMIT
    )
      break;
    lines += line;
    shown += 1;
  }
  const rest = notes.length - shown;
  return `${body}${lines}${lines ? "\n" : ""}${rest > 0 ? `\n${rest} more notes are in Memoir.\n` : ""}${end}`;
}

/** Replaces an existing marker block, or appends one, leaving the rest of the file alone. */
export function spliceBlock(current: string, block: string): string {
  const start = current.indexOf(MARK_START);
  const end = current.indexOf(MARK_END, start);
  if (start >= 0 && end > start)
    return (
      current.slice(0, start) +
      block.trimEnd() +
      current.slice(end + MARK_END.length)
    );
  return current.trim() === "" ? block : `${current.trimEnd()}\n\n${block}`;
}

async function tracked(file: string): Promise<boolean> {
  return run(
    "git",
    [
      "-C",
      path.dirname(file),
      "ls-files",
      "--error-unmatch",
      path.basename(file),
    ],
    {
      timeout: 3000,
      windowsHide: true,
    },
  ).then(
    () => true,
    () => false,
  );
}

/** `memoir export --project <slug> --to <file> [--yes] [--include-notes] [--include-agents]` (D-81). */
export async function runExportCommand(
  args: readonly string[],
  io: Out = {},
): Promise<number> {
  const { out, err } = writers(io);
  let values: {
    project?: string;
    to?: string;
    yes?: boolean;
    "include-notes"?: boolean;
    "include-agents"?: boolean;
  };
  try {
    ({ values } = parseArgs({
      args: [...args],
      strict: true,
      allowPositionals: false,
      options: {
        project: { type: "string" },
        to: { type: "string" },
        yes: { type: "boolean" },
        "include-notes": { type: "boolean" },
        "include-agents": { type: "boolean" },
      },
    }));
  } catch {
    values = {};
  }
  const { project, to } = values;
  if (!project || !isValidSlug(project) || !to) {
    err(
      "[memoir] INVALID_INPUT: usage: memoir export --project <slug> --to <file> [--yes] [--include-notes] [--include-agents]\n",
    );
    return 1;
  }
  try {
    const store = resolveStorePath();
    await assertStoreAvailable(store);
    const { brief, notes, instructions } = await readIndex(
      store,
      {
        brief: undefined as IndexedMemory | undefined,
        notes: [] as IndexedMemory[],
        instructions: [] as IndexedMemory[],
      },
      (index) => ({
        brief: trustedBrief(index, project),
        notes: index.list({ project, status: "active", limit: 500 }).items,
        instructions: trustedInstructions(index, project, false),
      }),
    );
    // D-83: a rules file holds instructions, so notes go in only when asked, agents' last.
    const withNotes = values["include-notes"] || values["include-agents"];
    const chosen = withNotes
      ? notes.filter(
          (n) =>
            n.id !== brief?.id &&
            (values["include-agents"] || n.writer === "user"),
        )
      : [];
    const file = path.resolve(to);
    const current = await fs.readFile(file, "utf8").catch(() => "");
    const markedBrief = brief
      ? `[${brief.writer}${brief.status === "flagged" ? ", flagged" : ""}] ${brief.content}`
      : undefined;
    const markedInstructions = instructions
      .filter(isUserConfirmedInstruction)
      .map((n) => {
        const marks = [n.writer, n.created.slice(0, 10)];
        if (n.status === "flagged") marks.push("flagged");
        return `[${marks.join(", ")}] ${n.content}`;
      });
    const block = exportBlock(
      project,
      markedBrief,
      chosen.map((n) => n.content),
      markedInstructions,
    );
    const next = spliceBlock(current, block);
    out(`${block}\n`);
    out(
      `${brief ? "The brief, " : ""}${instructions.length} instructions and ${chosen.length} notes.${withNotes ? "" : " Add --include-notes for your notes, or --include-agents for every active note."}\n`,
    );
    if (await tracked(file))
      err(
        `[memoir] ${file} is tracked by git, so these notes would be committed with it.\n`,
      );
    if (next === current) {
      out(`${file} is already up to date.\n`);
      return 0;
    }
    if (!values.yes) {
      out(
        `Nothing written. Run again with --yes to write this into ${file}.\n`,
      );
      return 0;
    }
    await writeFileAtomic(file, next);
    out(`Wrote the Memoir block into ${file}.\n`);
    return 0;
  } catch (error) {
    err(`[memoir] ${cliFailure(error)}\n`);
    return 1;
  }
}

/** One item per heading section, frontmatter and Memoir's own block removed. */
export function splitRuleFile(text: string): string[] {
  let body = text.replace(/\r\n?/gu, "\n");
  const start = body.indexOf(MARK_START);
  const end = body.indexOf(MARK_END, start);
  if (start >= 0 && end > start)
    body = body.slice(0, start) + body.slice(end + MARK_END.length);
  body = body.replace(/^---\n[\s\S]*?\n---\n/u, "");
  const sections: string[] = [];
  let current: string[] = [];
  const flush = () => {
    const lines = current.join("\n").trim();
    const hasText = lines
      .split("\n")
      .some((l) => l.trim() !== "" && !/^#{1,6}\s/u.test(l));
    if (hasText) sections.push(lines);
    current = [];
  };
  for (const line of body.split("\n")) {
    if (/^#{1,6}\s/u.test(line)) flush();
    current.push(line);
  }
  flush();
  return sections;
}

export async function readRuleFiles(
  dir: string,
): Promise<{ file: string; items: string[] }[]> {
  const found: { file: string; items: string[] }[] = [];
  const cursorDir = path.join(dir, ".cursor", "rules");
  const cursorFiles = await fs.readdir(cursorDir).then(
    (names) =>
      names
        .filter((n) => n.endsWith(".mdc"))
        .sort()
        .map((n) => path.join(".cursor", "rules", n)),
    () => [],
  );
  for (const rel of [...RULE_FILES, ...cursorFiles]) {
    const stat = await fs.stat(path.join(dir, rel)).catch(() => null);
    if (!stat?.isFile() || stat.size > 1024 * 1024) continue;
    const items = splitRuleFile(await fs.readFile(path.join(dir, rel), "utf8"));
    if (items.length) found.push({ file: rel, items });
  }
  return found;
}

/** `memoir import repo [<dir>] --project <slug> [--yes]`: dry run unless --yes (D-81). */
export async function runImportRepo(
  dir: string,
  project: string,
  yes: boolean,
  io: Out = {},
): Promise<number> {
  const { out, err } = writers(io);
  try {
    const files = await readRuleFiles(path.resolve(dir));
    if (files.length === 0) {
      out(`No rule files found in ${path.resolve(dir)}.\n`);
      return 0;
    }
    for (const f of files) out(`${f.file}: ${f.items.length} sections\n`);
    const store = resolveStorePath();
    await assertStoreAvailable(store);
    await runImport({
      store,
      project,
      importer: "import-repo",
      items: files.flatMap((f) => f.items),
      dryRun: !yes,
      git: createStoreGit({ stderr: (line) => err(line) }),
      out,
    });
    if (!yes) out("Run again with --yes to import these.\n");
    return 0;
  } catch (error) {
    err(importFailureLine(error));
    return 1;
  }
}
