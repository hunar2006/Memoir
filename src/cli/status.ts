import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createStoreGit, type StoreGit } from "../git/index.js";
import { indexFilePath, openIndex } from "../index/index.js";
import {
  isValidId,
  projectsDir,
  resolveStorePath,
  reviewDir,
} from "../store/index.js";
import { assertStoreAvailable } from "../tools/context.js";
import { checkForUpdate } from "../update.js";

export interface StoreStatus {
  readonly store: string;
  /** null when the index cannot be read, so the counts are unknown. */
  readonly active: number | null;
  readonly flagged: number | null;
  readonly held: number;
  readonly index: "ready" | "not built yet" | "missing" | "needs rebuild";
  readonly git: "on" | "no repository yet" | "git not found";
}

const exists = (p: string): Promise<boolean> =>
  fs.lstat(p).then(
    () => true,
    () => false,
  );

const hasNoteFiles = (dir: string): Promise<boolean> =>
  fs
    .readdir(dir, { recursive: true })
    .then((names) => names.some((name) => name.endsWith(".md")))
    // Unreadable folder: keep reporting the index as missing.
    .catch(() => true);

/** Reads only; takes no lock and changes nothing. */
export async function readStoreStatus(
  store: string,
  git: StoreGit = createStoreGit(),
  visibleOnly = false,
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
        if (visibleOnly) ({ active, flagged } = db.uiCounts());
        else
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

  // A store with no notes yet has nothing to count; the server builds the index
  // the first time a tool connects, so "missing" would only alarm a new user.
  if (index === "missing" && !(await hasNoteFiles(projectsDir(store)))) {
    index = "not built yet";
    active = 0;
    flagged = 0;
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
    status.index === "ready"
      ? "ready"
      : status.index === "not built yet"
        ? "not built yet (it builds when a tool first connects)"
        : `${status.index} (run memoir reindex)`;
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
      `${status.held} held ${status.held === 1 ? "note is" : "notes are"} outside projects. Run memoir ui to inspect ${status.held === 1 ? "it" : "them"}.`,
    );
  return `${lines.join("\n")}\n`;
}

async function sessionStartHookState(
  homeDir = os.homedir(),
): Promise<string[]> {
  const files: [string, string][] = [
    ["claude-code", path.join(homeDir, ".claude", "settings.json")],
    ["cursor", path.join(homeDir, ".cursor", "hooks.json")],
    ["codex", path.join(homeDir, ".codex", "hooks.json")],
  ];
  const enabled: string[] = [];
  for (const [id, file] of files) {
    const text = await fs.readFile(file, "utf8").catch(() => "");
    if (text.includes("context") && text.includes("--hook")) enabled.push(id);
  }
  return enabled;
}

/** `memoir status`: plain text, changes no notes or settings. Returns the exit code. */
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
  const hooks = await sessionStartHookState();
  out(
    `${formatStoreStatus(await readStoreStatus(store))}Session start rules: ${hooks.length ? `on (${hooks.join(", ")})` : "off"}
`,
  );
  // Printed last, so a slow network never delays the status itself.
  const update = await checkForUpdate();
  if (update.enabled && update.available)
    out(
      `Memoir ${update.latest} is available (you have ${update.current}). Run memoir update.\n`,
    );
  return 0;
}
