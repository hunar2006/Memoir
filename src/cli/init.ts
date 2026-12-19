import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isSea } from "node:sea";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  createGitProcessState,
  createStoreGit,
  type StoreGit,
} from "../git/index.js";
import {
  permissionsFilePath,
  serializePermissionsTemplate,
  validateAndDeduplicateClientIds,
  type PermissionsTemplateAccess,
} from "../permissions/index.js";
import { projectsDir, resolveStorePath, reviewDir } from "../store/index.js";

function errorCode(error: unknown): string | undefined {
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof (error as { code?: unknown }).code === "string"
  ) {
    return (error as { code: string }).code;
  }
  return undefined;
}

const PROJECT_MARKERS = [
  "package.json",
  "pyproject.toml",
  "Cargo.toml",
  "go.mod",
  "pom.xml",
  "src",
];

/** Common project files at the top of a folder, so setup can warn before using it. */
async function projectMarkers(folder: string): Promise<string[]> {
  const found: string[] = [];
  for (const name of PROJECT_MARKERS)
    if ((await pathExists(path.join(folder, name))) === true) found.push(name);
  return found;
}

export const GITIGNORE_CONTENT = ".index/\n.write.lock\n.contacts/\n";
export const GITATTRIBUTES_CONTENT = "* text=auto eol=lf\n";

export interface OutputStream {
  write(chunk: string): unknown;
}

export interface InitOptions {
  readonly access?: PermissionsTemplateAccess;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly homeDir?: string;
  readonly stdout?: OutputStream;
  readonly stderr?: OutputStream;
  readonly git?: StoreGit;
}

function formatTomlString(value: string): string {
  if (!value.includes("'") && !/[\x00-\x1f\x7f]/.test(value)) {
    return `'${value}'`;
  }
  return JSON.stringify(value);
}

export interface LaunchCommand {
  readonly command: string;
  readonly args: readonly string[];
}

/** This install's own node and entry file; Memoir ships from GitHub releases, not npm (D-67). */
export function currentLaunchCommand(
  entryFile = fileURLToPath(new URL("./main.js", import.meta.url)),
): LaunchCommand {
  // A memoir.exe single executable runs itself; its bundled entry is not a CLI argument.
  if (arguments.length === 0 && isSea())
    return { command: process.execPath, args: [] };
  return { command: process.execPath, args: [entryFile] };
}

/** Format an MCP client config snippet that starts Memoir with `launch`. */
export function formatClientSnippet(
  clientId: string,
  memoirHome?: string,
  launch: LaunchCommand = currentLaunchCommand(),
): string {
  if (clientId === "codex") {
    const envEntries = [`MEMOIR_CLIENT = ${JSON.stringify(clientId)}`];
    if (memoirHome !== undefined) {
      envEntries.push(`MEMOIR_HOME = ${formatTomlString(memoirHome)}`);
    }
    return [
      "[mcp_servers.memoir]",
      `command = ${formatTomlString(launch.command)}`,
      `args = [${launch.args.map(formatTomlString).join(", ")}]`,
      `env = { ${envEntries.join(", ")} }`,
    ].join("\n");
  }

  const env: Record<string, string> = {
    MEMOIR_CLIENT: clientId,
  };
  if (memoirHome !== undefined) {
    env.MEMOIR_HOME = memoirHome;
  }
  return JSON.stringify(
    {
      mcpServers: {
        memoir: {
          command: launch.command,
          args: [...launch.args],
          env,
        },
      },
    },
    null,
    2,
  );
}

async function checkStoreTargetAvailable(storePath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(storePath);
    return stat.isDirectory();
  } catch (error) {
    if (errorCode(error) !== "ENOENT") {
      return false;
    }
    // Distinguish a truly missing path from a dangling symlink at storePath.
    try {
      await fs.lstat(storePath);
      return false;
    } catch (lstatError) {
      return errorCode(lstatError) === "ENOENT";
    }
  }
}

async function pathExists(targetPath: string): Promise<boolean | "error"> {
  try {
    await fs.lstat(targetPath);
    return true;
  } catch (error) {
    return errorCode(error) === "ENOENT" ? false : "error";
  }
}

// Top-level names a fresh or half-made Memoir store may already hold.
const STORE_ENTRY_NAMES = new Set([
  ".git",
  ".gitignore",
  ".gitattributes",
  ".index",
  "projects",
  "review",
  "permissions.yaml",
  "approvals.yaml",
  "kept-pairs.yaml",
  "links.yaml",
  ".DS_Store",
  "desktop.ini",
  "Thumbs.db",
]);

/** True when storePath is already a git repo holding files that are not Memoir's. */
async function isForeignGitRepo(storePath: string): Promise<boolean> {
  if ((await pathExists(path.join(storePath, ".git"))) !== true) return false;
  const names = await fs.readdir(storePath).catch(() => []);
  return names.some(
    (name) => !STORE_ENTRY_NAMES.has(name) && !name.startsWith(".write.lock"),
  );
}

async function writeExclusiveFile(
  filePath: string,
  content: string,
): Promise<"created" | "exists"> {
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(filePath, "wx");
  } catch (error) {
    const code = errorCode(error);
    if (code === "EEXIST" || code === "EISDIR") {
      return "exists";
    }
    throw error;
  }

  let written = false;
  try {
    await handle.writeFile(content, "utf8");
    await handle.sync();
    written = true;
    return "created";
  } finally {
    await handle.close().catch(() => {});
    if (!written) {
      await fs.rm(filePath, { force: true }).catch(() => {});
    }
  }
}

async function walkAncestorsForGit(startDir: string): Promise<string | null> {
  let current = path.resolve(startDir);
  while (true) {
    try {
      await fs.lstat(path.join(current, ".git"));
      return current;
    } catch {
      // Ignore missing or inaccessible ancestor entries rather than failing init.
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

/** The root of the git working tree that holds `storePath`, or null. */
export async function findGitWorkingTreeRoot(
  storePath: string,
): Promise<string | null> {
  const resolved = path.resolve(storePath);
  const direct = await walkAncestorsForGit(resolved);
  if (direct !== null) {
    return direct;
  }
  const real = await fs.realpath(resolved).catch(() => null);
  if (real !== null && real !== resolved) {
    return walkAncestorsForGit(real);
  }
  return null;
}

/** `memoir init`. Returns the exit code (0 or 1). */
export async function runInit(
  args: readonly string[],
  options?: InitOptions,
): Promise<number> {
  const env = options?.env ?? process.env;
  const homeDir = options?.homeDir ?? os.homedir();
  const stdout = options?.stdout ?? process.stdout;
  const stderr = options?.stderr ?? process.stderr;

  let rawClients: string[];
  try {
    const parsed = parseArgs({
      args: [...args],
      options: {
        client: {
          type: "string",
          multiple: true,
        },
      },
      strict: true,
      allowPositionals: false,
    });
    rawClients = parsed.values.client ?? [];
  } catch (error) {
    const firstLine =
      error instanceof Error
        ? error.message.split(/\r?\n/, 1)[0] || "Invalid arguments."
        : "Invalid arguments.";
    stderr.write(`[memoir] INVALID_INPUT: ${firstLine}\n`);
    return 1;
  }

  const validated = validateAndDeduplicateClientIds(rawClients);
  if (!validated.ok) {
    stderr.write(`[memoir] INVALID_INPUT: ${validated.reason}\n`);
    return 1;
  }
  const clientIds = validated.clientIds;

  const storePath = resolveStorePath(env, homeDir);
  const memoirHomeSet =
    env.MEMOIR_HOME !== undefined && env.MEMOIR_HOME.trim() !== "";
  const permPath = permissionsFilePath(storePath);

  if (!(await checkStoreTargetAvailable(storePath))) {
    stderr.write("[memoir] STORE_UNAVAILABLE\n");
    return 1;
  }

  const permStatus = await pathExists(permPath);
  if (permStatus === true) {
    stderr.write(`[memoir] PERMISSIONS_EXISTS: ${permPath} was not changed\n`);
    return 1;
  }
  if (permStatus === "error") {
    stderr.write("[memoir] STORE_UNAVAILABLE\n");
    return 1;
  }
  if (await isForeignGitRepo(storePath)) {
    stderr.write(
      `[memoir] STORE_UNAVAILABLE: ${storePath} is already a git repository with other files in it. Point MEMOIR_HOME at an empty folder.\n`,
    );
    return 1;
  }

  const code = await projectMarkers(storePath);
  if (code.length > 0) {
    // Not refused: an existing folder can be a fine store. Say so, since notes and
    // code side by side is usually a mistaken MEMOIR_HOME.
    stderr.write(
      `[memoir] Note: ${storePath} looks like a code project (${code.join(", ")}). Memoir will keep notes there anyway. If that is not what you meant, point MEMOIR_HOME at an empty folder.\n`,
    );
  }

  try {
    await fs.mkdir(storePath, { recursive: true });
    await fs.mkdir(projectsDir(storePath), { recursive: true });
    await fs.mkdir(reviewDir(storePath), { recursive: true });
    await writeExclusiveFile(
      path.join(storePath, ".gitignore"),
      GITIGNORE_CONTENT,
    );
    await writeExclusiveFile(
      path.join(storePath, ".gitattributes"),
      GITATTRIBUTES_CONTENT,
    );
  } catch {
    stderr.write("[memoir] STORE_UNAVAILABLE\n");
    return 1;
  }

  const permissionsContent = serializePermissionsTemplate(
    clientIds,
    options?.access,
  );
  try {
    const result = await writeExclusiveFile(permPath, permissionsContent);
    if (result === "exists") {
      stderr.write(
        `[memoir] PERMISSIONS_EXISTS: ${permPath} was not changed\n`,
      );
      return 1;
    }
  } catch {
    stderr.write("[memoir] STORE_UNAVAILABLE\n");
    return 1;
  }

  const gitRoot = await findGitWorkingTreeRoot(storePath);
  if (gitRoot !== null) {
    stderr.write(
      `[memoir] Warning: ${storePath} is inside a git working tree (${gitRoot}). Keep MEMOIR_HOME outside any folder a coding agent works in (SPEC 3 item 7).\n`,
    );
  }

  const git =
    options?.git ??
    createStoreGit({
      env,
      stderr: (line) => stderr.write(line),
      processState: createGitProcessState(),
    });
  const repoResult = await git.ensureRepo(storePath);
  if (repoResult.status === "failed") {
    await fs.rm(permPath, { force: true }).catch(() => {});
    stderr.write(`[memoir] GIT_FAILED: ${repoResult.error.message}\n`);
    return 1;
  }
  if (repoResult.status !== "unavailable") {
    // The store is usable even if this commit fails; the next save commits normally.
    const commitResult = await git
      .commitInit(storePath, [".gitignore", ".gitattributes", permPath])
      .catch(() => ({ status: "failed" as const }));
    if (commitResult.status === "failed") {
      stderr.write("[memoir] GIT_FAILED: setup files were not committed\n");
    }
  }

  if (clientIds.length === 0) {
    stderr.write(
      "[memoir] Note: no --client flags provided; every client is denied until permissions.yaml is edited or memoir init is rerun on a fresh store.\n",
    );
  }

  stdout.write(`Created ${permPath}\n`);
  const snippetHome = memoirHomeSet ? storePath : undefined;
  const launch = currentLaunchCommand();
  for (const clientId of clientIds) {
    const format = clientId === "codex" ? "TOML" : "JSON";
    const snippet = formatClientSnippet(clientId, snippetHome, launch);
    stdout.write(`\n${clientId} (${format}):\n${snippet}\n`);
  }

  return 0;
}
