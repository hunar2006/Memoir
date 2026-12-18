import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { writeFileAtomic } from "./store/files.js";
import { defaultAskConfigPath } from "./ui/ask/settings.js";
import { packageVersion } from "./version.js";

// D-122: Memoir asks GitHub for the latest release number at most once a day, only while
// `memoir ui` runs or when asked. Nothing about the user is sent. Off in the page's
// Settings, or with MEMOIR_NO_UPDATE_CHECK=1.

export const LATEST_RELEASE_API =
  "https://api.github.com/repos/hunar2006/Memoir/releases/latest";
export const LATEST_TGZ =
  "https://github.com/hunar2006/Memoir/releases/latest/download/memoir.tgz";
const DAY_MS = 24 * 60 * 60 * 1000;

export interface UpdateStatus {
  readonly current: string;
  readonly latest: string | null;
  readonly available: boolean;
  readonly enabled: boolean;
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
  /** The user asked (memoir update): check even with the daily check turned off in Settings. */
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
  const state = await readState(file);
  const enabled = state.enabled !== false && !env.MEMOIR_NO_UPDATE_CHECK;
  const status = (latest: string | null): UpdateStatus => ({
    current,
    latest,
    available: latest !== null && isNewer(latest, current),
    enabled,
  });
  const allowed =
    enabled || (options.explicit === true && !env.MEMOIR_NO_UPDATE_CHECK);
  if (!allowed) return status(state.latest ?? null);
  const now = options.now ?? new Date();
  const fresh =
    state.checkedAt !== undefined &&
    now.getTime() - Date.parse(state.checkedAt) < DAY_MS;
  if (fresh && !options.force) return status(state.latest ?? null);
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
    const latest =
      typeof tag === "string" && VERSION.test(tag)
        ? tag.replace(/^v/u, "")
        : null;
    await writeState(file, {
      ...state,
      checkedAt: now.toISOString(),
      ...(latest ? { latest } : {}),
    }).catch(() => {});
    return status(latest ?? state.latest ?? null);
  } catch {
    // Offline or GitHub unreachable: keep what we knew; never an error for the user.
    return status(state.latest ?? null);
  }
}

export async function setUpdateCheck(
  enabled: boolean,
  options: UpdateOptions = {},
): Promise<UpdateStatus> {
  const file = updateStatePath(options);
  await writeState(file, { ...(await readState(file)), enabled });
  return checkForUpdate(options);
}
