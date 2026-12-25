import { parseArgs } from "node:util";
import {
  detectProject,
  gitTopLevel,
  isValidSlug,
  linksFilePath,
  resolveStorePath,
  StoreFileError,
  writeLink,
} from "../store/index.js";
import { assertStoreAvailable } from "../tools/context.js";

const USAGE = "usage: memoir link [<slug>] | memoir link --remove";

/** D-75: map the current folder's git top level to a project, or show what is detected. */
export async function runLinkCommand(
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
  let slug: string | undefined;
  let remove = false;
  try {
    const { positionals, values } = parseArgs({
      args: [...args],
      strict: true,
      allowPositionals: true,
      options: { remove: { type: "boolean", default: false } },
    });
    if (positionals.length > 1 || (values.remove && positionals.length))
      throw new Error();
    slug = positionals[0];
    remove = values.remove === true;
  } catch {
    err(`[memoir] INVALID_INPUT: ${USAGE}\n`);
    return 1;
  }
  if (slug !== undefined && !isValidSlug(slug)) {
    err(
      "[memoir] INVALID_INPUT: a project name uses lowercase letters, digits and dashes\n",
    );
    return 1;
  }
  const store = resolveStorePath();
  await assertStoreAvailable(store);
  const folder = (await gitTopLevel(cwd)) ?? cwd;
  if (remove || slug !== undefined) {
    try {
      await writeLink(store, folder, remove ? null : slug!);
    } catch (error) {
      if (
        !(error instanceof StoreFileError) ||
        error.code !== "FILE_READ_FAILED"
      )
        throw error;
      err(`[memoir] ${error.code}: ${error.message}\n`);
      return 1;
    }
    out(
      remove
        ? `Removed the link for ${folder}.\n`
        : `Linked ${folder} to project ${slug} (in ${linksFilePath(store)}).\n`,
    );
    return 0;
  }
  const found = await detectProject(store, [
    { folder: cwd, explicit: true, source: "this folder" },
  ]);
  if (found.ok)
    out(
      `Project ${found.project} for ${found.folder}, from the ${found.how}.\n`,
    );
  else out(`${found.reason}\n`);
  return 0;
}
