import fs from "node:fs/promises";
import { parseArgs } from "node:util";
import { createStoreGit } from "../git/index.js";
import {
  importFailureLine,
  refusalReason,
  runImport,
} from "../importers/run.js";
import { isValidSlug, projectDir, resolveStorePath } from "../store/index.js";
import { assertStoreAvailable } from "../tools/context.js";

const USAGE = 'usage: memoir add "<text>" --project <slug>';

/** D-71: save one note as the user, through the same checks as an import. */
export async function runAddCommand(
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
    if (positionals.length === 1) text = positionals[0];
    project = values.project;
  } catch {
    // fall through to the usage error below
  }
  if (text === undefined || project === undefined) {
    err(`[memoir] INVALID_INPUT: ${USAGE}\n`);
    return 1;
  }
  try {
    const store = resolveStorePath();
    await assertStoreAvailable(store);
    const isNew =
      isValidSlug(project) &&
      (await fs.stat(projectDir(store, project)).then(
        () => false,
        () => true,
      ));
    const counts = await runImport({
      store,
      project,
      importer: "user",
      items: [text],
      dryRun: false,
      git: createStoreGit({ stderr: (line) => err(line) }),
      out: () => {},
    });
    if (counts.active || counts.flagged)
      out(
        `Saved to ${project}${counts.flagged ? " as flagged, since a safety check matched" : ""}.${isNew ? ` ${project} is a new project.` : ""}\n`,
      );
    else if (counts.duplicate) out(`Already saved in ${project}.\n`);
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
