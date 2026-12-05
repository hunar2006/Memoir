import fs from "node:fs/promises";
import path from "node:path";
import { createStoreGit, type StoreGit } from "../git/index.js";
import { indexFilePath, openIndex } from "../index/index.js";
import { isValidId, resolveStorePath, reviewDir } from "../store/index.js";
import { assertStoreAvailable } from "../tools/context.js";

export interface StoreStatus {
  readonly store: string;
  /** null when the index cannot be read, so the counts are unknown. */
  readonly active: number | null;
  readonly flagged: number | null;
  readonly held: number;
  readonly index: "ready" | "missing" | "needs rebuild";
  readonly git: "on" | "no repository yet" | "git not found";
}

const exists = (p: string): Promise<boolean> =>
  fs.lstat(p).then(
    () => true,
    () => false,
  );

/** Reads only; takes no lock and changes nothing. */
export async function readStoreStatus(
  store: string,
  git: StoreGit = createStoreGit(),
): Promise<StoreStatus> {
  const held = await fs
    .readdir(reviewDir(store))
    .then((names) =>
      names.filter(
        (name) => name.endsWith(".md") && isValidId(name.slice(0, -3)),
      ),
    )
    .catch(() => []);

  let index: StoreStatus["index"] = "missing";
  let active: number | null = null;
  let flagged: number | null = null;
  if (await exists(indexFilePath(store))) {
    try {
      const db = await openIndex(store, { mode: "readonly" });
      try {
        active = 0;
        flagged = 0;
        for (const project of db.listProjects()) {
          const summary = db.getProjectSummary(project);
          active += summary?.counts.active ?? 0;
          flagged += summary?.counts.flagged ?? 0;
        }
        index = "ready";
      } finally {
        db.close();
      }
    } catch {
      index = "needs rebuild";
      active = null;
      flagged = null;
    }
  }

  const gitState: StoreStatus["git"] = !(await git.probe()).available
    ? "git not found"
    : (await exists(path.join(store, ".git")))
      ? "on"
      : "no repository yet";

  return { store, active, flagged, held: held.length, index, git: gitState };
}

export function formatStoreStatus(status: StoreStatus): string {
  const count = (n: number | null): string =>
    n === null ? "unknown" : String(n);
  const indexLine =
    status.index === "ready" ? "ready" : `${status.index} (run memoir reindex)`;
  const lines = [
    `Store:   ${status.store}`,
    `Active:  ${count(status.active)}`,
    `Flagged: ${count(status.flagged)}`,
    `Held:    ${status.held}`,
    `Index:   ${indexLine}`,
    `Git:     ${status.git}`,
  ];
  if (status.held > 0)
    lines.push(
      `${status.held} held ${status.held === 1 ? "note is" : "notes are"} waiting for review. Run memoir ui to review ${status.held === 1 ? "it" : "them"}.`,
    );
  return `${lines.join("\n")}\n`;
}

/** `memoir status`: plain text, read only. Returns the exit code. */
export async function runStatus(
  args: readonly string[],
  out: (text: string) => void = (t) => process.stdout.write(t),
  err: (text: string) => void = (t) => process.stderr.write(t),
): Promise<number> {
  if (args.length !== 0) {
    err("[memoir] INVALID_INPUT: usage: memoir status\n");
    return 1;
  }
  const store = resolveStorePath();
  await assertStoreAvailable(store);
  out(formatStoreStatus(await readStoreStatus(store)));
  return 0;
}
