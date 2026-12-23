import { parseArgs } from "node:util";
import { createStoreGit } from "../git/index.js";
import {
  importFailureLine,
  refusalReason,
  runImport,
} from "../importers/run.js";
import { isValidSlug, resolveStorePath } from "../store/index.js";
import { assertStoreAvailable } from "../tools/context.js";
import { displayHiddenCodePoints } from "../tools/render-memory.js";
import {
  isUserConfirmedInstruction,
  trustedInstructions,
} from "../tools/trusted.js";
import { readIndex } from "./context.js";

const USAGE = 'usage: memoir instruct --project <slug|global> ["<text>"]';

/** D-83: list a project's instructions (and global's), or add one as the user. */
export async function runInstructCommand(
  args: readonly string[],
  io: { out?: (t: string) => void; err?: (t: string) => void } = {},
): Promise<number> {
  const out = io.out ?? ((t) => process.stdout.write(t));
  const err = io.err ?? ((t) => process.stderr.write(t));
  let text: string | undefined;
  let project: string | undefined;
  try {
    const { positionals, values } = parseArgs({
      args: [...args],
      strict: true,
      allowPositionals: true,
      options: { project: { type: "string" } },
    });
    if (positionals.length > 1) throw new Error();
    text = positionals[0];
    project = values.project;
  } catch {
    project = undefined;
  }
  if (project === undefined || !isValidSlug(project)) {
    err(`[memoir] INVALID_INPUT: ${USAGE}\n`);
    return 1;
  }
  try {
    const store = resolveStorePath();
    await assertStoreAvailable(store);
    if (text === undefined) {
      const list = await readIndex(store, [], (index) =>
        trustedInstructions(index, project, true),
      );
      if (list.length === 0) out(`No instructions for ${project} yet.\n`);
      for (const note of list)
        out(
          `${note.id}  (${note.project}) ${isUserConfirmedInstruction(note) ? "" : `[suggested by ${note.writer}, not a rule yet] `}${note.status === "flagged" ? "[flagged] " : ""}${displayHiddenCodePoints(note.content)}\n`,
        );
      if (list.length) out("Remove one with memoir delete <id>.\n");
      return 0;
    }
    const counts = await runImport({
      store,
      project,
      importer: "user",
      items: [{ text, tags: ["instruction"] }],
      dryRun: false,
      git: createStoreGit({ stderr: (line) => err(line) }),
      out: () => {},
    });
    if (counts.active || counts.flagged)
      out(
        `Added an instruction for ${project === "global" ? "every project" : project}${counts.flagged ? ", flagged since a safety check matched. Check it in memoir ui" : ""}.\n`,
      );
    else if (counts.duplicate) out("That instruction already exists.\n");
    else {
      err(
        `[memoir] Not saved: ${refusalReason({ text, tags: ["instruction"] })}.\n`,
      );
      return 1;
    }
    return 0;
  } catch (error) {
    err(importFailureLine(error));
    return 1;
  }
}
