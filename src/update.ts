import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { writeFileAtomic } from "./store/files.js";
import { defaultAskConfigPath } from "./ui/ask/settings.js";
import { packageVersion } from "./version.js";

// D-122: Memoir asks GitHub for the latest release number at most once a day, only while
// `memoir ui` runs, on `memoir status`, or when asked. Nothing about the user is sent. Off in the page's
// Settings, or with MEMOIR_NO_UPDATE_CHECK=1.

export const LATEST_RELEASE_API =
  "https://api.github.com/repos/hunar2006/Memoir/releases/latest";
export const RELEASE_DOWNLOAD =
  "https://github.com/hunar2006/Memoir/releases/download";
const DAY_MS = 24 * 60 * 60 * 1000;

export interface UpdateStatus {
  readonly current: string;
  readonly latest: string | null;
  readonly available: boolean;
  readonly enabled: boolean;
  readonly canCheck: boolean;
  readonly checkedAt: string | null;
  readonly checkFailed?: boolean;
}

interface UpdateState {
  enabled?: boolean;
  checkedAt?: string;
  latest?: string;
}

export interface UpdateOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly homeDir?: string;
  readonly platform?: NodeJS.Platform;
  readonly fetchImpl?: typeof fetch;
  readonly now?: Date;
  /** Ask GitHub even when the last check was under a day ago. */
  readonly force?: boolean;
  /** The user asked: check even with the daily check turned off in Settings. */
  readonly explicit?: boolean;
}

export function updateStatePath(options: UpdateOptions = {}): string {
  return path.join(
    path.dirname(
      defaultAskConfigPath(
        options.env ?? process.env,
        options.homeDir ?? os.homedir(),
        options.platform ?? process.platform,
      ),
    ),
    "update.json",
  );
}

async function readState(file: string): Promise<UpdateState> {
  try {
    const raw = JSON.parse(await fs.readFile(file, "utf8")) as unknown;
    return raw && typeof raw === "object" ? (raw as UpdateState) : {};
  } catch {
    return {};
  }
}

async function writeState(file: string, state: UpdateState): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await writeFileAtomic(file, `${JSON.stringify(state, null, 2)}\n`);
}

const VERSION = /^v?(\d+)\.(\d+)\.(\d+)$/u;

/** True when `latest` is a higher plain x.y.z than `current`; anything else is not newer. */
export function isNewer(latest: string, current: string): boolean {
  const a = VERSION.exec(latest);
  const b = VERSION.exec(current.replace(/[-+].*$/u, ""));
  if (!a || !b) return false;
  for (let i = 1; i <= 3; i++) {
    const diff = Number(a[i]) - Number(b[i]);
    if (diff !== 0) return diff > 0;
  }
  return false;
}

export async function checkForUpdate(
  options: UpdateOptions = {},
): Promise<UpdateStatus> {
  const current = packageVersion();
  const env = options.env ?? process.env;
  const file = updateStatePath(options);
  let state = await readState(file);
  const canCheck = !env.MEMOIR_NO_UPDATE_CHECK;
  const status = (checkFailed = false): UpdateStatus => ({
    current,
    latest: state.latest ?? null,
    available: state.latest != null && isNewer(state.latest, current),
    enabled: state.enabled !== false && canCheck,
    canCheck,
    checkedAt: state.checkedAt ?? null,
    ...(checkFailed ? { checkFailed: true } : {}),
  });
  if (!canCheck || (state.enabled === false && !options.explicit))
    return status();
  const now = options.now ?? new Date();
  const fresh =
    state.checkedAt !== undefined &&
    now.getTime() - Date.parse(state.checkedAt) < DAY_MS;
  if (fresh && !options.force) return status();
  let latest: string | null = null;
  try {
    const response = await (options.fetchImpl ?? fetch)(LATEST_RELEASE_API, {
      headers: {
        accept: "application/vnd.github+json",
        "user-agent": `memoir/${current}`,
      },
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error(String(response.status));
    const tag = ((await response.json()) as { tag_name?: unknown }).tag_name;
    latest =
      typeof tag === "string" && VERSION.test(tag)
        ? tag.replace(/^v/u, "")
        : null;
  } catch {
    // Keep the cached release if GitHub is unreachable.
  }
  // Re-read after the request so a preference changed during the check is kept.
  state = {
    ...(await readState(file)),
    checkedAt: now.toISOString(),
    ...(latest ? { latest } : {}),
  };
  await writeState(file, state).catch(() => {});
  return status(latest === null);
}

export async function setUpdateCheck(
  enabled: boolean,
  options: UpdateOptions = {},
): Promise<UpdateStatus> {
  const file = updateStatePath(options);
  await writeState(file, { ...(await readState(file)), enabled });
  return checkForUpdate(options);
}

/** The hash SHA256SUMS lists for `name`; throws unless exactly one well formed line names it. */
export function expectedSha256(sums: string, name: string): string {
  const hits = sums
    .split(/\r?\n/u)
    .map((line) => /^([0-9a-f]{64}) [ *](.+)$/u.exec(line.trim()))
    .filter((m) => m?.[2] === name);
  if (hits.length !== 1)
    throw new Error(`SHA256SUMS has no single entry for ${name}`);
  return hits[0]![1]!;
}

/**
 * Downloads memoir.tgz of release `version` into `dir` and checks it against that release's
 * SHA256SUMS. Throws, writing nothing, unless the bytes match: nothing unverified is installed.
 */
export async function downloadVerifiedPackage(
  version: string,
  dir: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  if (!VERSION.test(version))
    throw new Error(`not a release version: ${version}`);
  const base = `${RELEASE_DOWNLOAD}/v${version.replace(/^v/u, "")}`;
  const get = async (name: string): Promise<Buffer> => {
    const response = await fetchImpl(`${base}/${name}`, {
      signal: AbortSignal.timeout(120_000),
    });
    if (!response.ok) throw new Error(`${name}: HTTP ${response.status}`);
    return Buffer.from(await response.arrayBuffer());
  };
  const expected = expectedSha256(
    (await get("SHA256SUMS")).toString("utf8"),
    "memoir.tgz",
  );
  const bytes = await get("memoir.tgz");
  if (createHash("sha256").update(bytes).digest("hex") !== expected)
    throw new Error("memoir.tgz does not match the release checksum");
  const file = path.join(dir, "memoir.tgz");
  await fs.writeFile(file, bytes);
  return file;
}
