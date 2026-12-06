import { parseArgs } from "node:util";
import { createStoreGit } from "../git/index.js";
import { ImportError, runImport } from "../importers/run.js";
import { isValidSlug, resolveStorePath } from "../store/index.js";
import { assertStoreAvailable } from "../tools/context.js";
import { displayHiddenCodePoints } from "../tools/render-memory.js";
import { isTrusted } from "../tools/trusted.js";
import { readIndex } from "./context.js";

const USAGE = 'usage: memoir brief --project <slug> ["<text>"]';

/** D-76: show or set a project's brief, as the user, replacing the current one. */
export async function runBriefCommand(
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
    const current = await readIndex(
      store,
      [],
      (index) => index.list({ project, tags: ["brief"], limit: 5 }).items,
    );
    if (text === undefined) {
      const shown = current.find((note) => isTrusted(note, "brief"));
      out(
        shown
          ? `${displayHiddenCodePoints(shown.content)}\n`
          : `${project} has no brief yet.\n`,
      );
      return 0;
    }
    const counts = await runImport({
      store,
      project,
      importer: "user",
      items: [
        { text, tags: ["brief"], supersedes: current.map((note) => note.id) },
      ],
      dryRun: false,
      git: createStoreGit({ stderr: (line) => err(line) }),
      out: () => {},
    });
    if (counts.active || counts.flagged) out(`Set the brief for ${project}.\n`);
    else if (counts.review)
      out("Held for review, since it looks like an attack. Open memoir ui.\n");
    else if (counts.duplicate)
      out(`That is already the brief for ${project}.\n`);
    else {
      err(
        "[memoir] Not saved: it is empty, over 1,500 characters, or contains a secret.\n",
      );
      return 1;
    }
    return 0;
  } catch (error) {
    const code =
      error instanceof ImportError
        ? `${error.code}: ${error.message}`
        : ((error as { code?: string }).code ?? "INTERNAL");
    err(`[memoir] ${code}\n`);
    return 1;
  }
}
