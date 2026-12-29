import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { createAsk } from "./ask/index.js";
import { runSetup } from "../cli/setup.js";
import { readStoreStatus } from "../cli/status.js";
import { resolveTimeArg } from "../cli/timeline.js";
import { createStoreGit, type StoreGit } from "../git/index.js";
import { rebuildIndex, shareReadonlyIndex } from "../index/index.js";
import {
  addClientWithFullAccess,
  permissionsFilePath,
} from "../permissions/index.js";
import {
  isValidId,
  isValidSlug,
  isValidTag,
  isValidWriter,
} from "../store/index.js";
import { writeFileAtomic } from "../store/files.js";
import { branchStamp } from "../store/format.js";
import { recordKeptPair } from "../store/kept-pairs.js";
import { checkForUpdate, isNewer, setUpdateCheck } from "../update.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  CLAUDE_PLUGIN_REUPLOAD,
  saveClaudePlugin,
} from "../cli/claude-plugin.js";
import { currentLaunchCommand } from "../cli/init.js";
import { packageVersion } from "../version.js";
import { withWriteLock } from "../store/lock.js";
import {
  approveHeld,
  confirmInstruction,
  deleteMemory,
  markFine,
  rejectHeld,
  UserActionError,
} from "../store/user-actions.js";
import {
  heldDetail,
  decisionHistory,
  handoffView,
  latestHandoffView,
  firstHandoffView,
  dismissFirstHandoff,
  listHeld,
  listLeftInPlace,
  listMemories,
  memoryDetail,
  qualityView,
  timelineView,
  demoToolsInfo,
  toolsInfo,
  waitingCount,
} from "./data.js";
import {
  activity,
  addInstruction,
  addNote,
  editNote,
  listProjectPage,
  mergeNotes,
  pinNote,
  projectContextText,
} from "./projects.js";

// `memoir ui` serves an allowlist of assets and a session API on 127.0.0.1 only.
// Every check below has its own test in tests/ui/server.test.ts.

export const CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'";

const SECURITY_HEADERS: readonly (readonly [string, string])[] = [
  ["Content-Security-Policy", CSP],
  ["X-Content-Type-Options", "nosniff"],
  ["Referrer-Policy", "no-referrer"],
  ["Cross-Origin-Opener-Policy", "same-origin"],
  ["Cross-Origin-Resource-Policy", "same-origin"],
  ["Cache-Control", "no-store"],
];

const STATIC_FILES: Readonly<Record<string, readonly [string, string]>> = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/app.css": ["app.css", "text/css; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/ask.js": ["ask.js", "text/javascript; charset=utf-8"],
  "/ask.css": ["ask.css", "text/css; charset=utf-8"],
  // Atkinson Hyperlegible Next and Mono, OFL 1.1 (licenses in ui/fonts).
  "/fonts/atkinson-next.woff2": ["fonts/atkinson-next.woff2", "font/woff2"],
  "/fonts/atkinson-mono.woff2": ["fonts/atkinson-mono.woff2", "font/woff2"],
  "/favicon.svg": ["favicon.svg", "image/svg+xml"],
  "/apps/claude.png": ["apps/claude.png", "image/png"],
  "/apps/chatgpt.png": ["apps/chatgpt.png", "image/png"],
  "/apps/grok-build.png": ["apps/grok-build.png", "image/png"],
  "/apps/antigravity.png": ["apps/antigravity.png", "image/png"],
};

export const IDLE_MS = 15 * 60 * 1000;
const MAX_BODY_BYTES = 64 * 1024;
const HASH = /^[0-9a-f]{64}$/u;
const UPDATE_VERSION_ROUTE = "/api/update/version";

export interface UiServerOptions {
  readonly askConfigPath?: string;
  readonly demo?: boolean;
  readonly providerFetch?: typeof fetch;
  readonly store: string;
  readonly idleMs?: number;
  readonly git?: StoreGit;
  /** Folder holding index.html, app.css and app.js. */
  readonly staticDir?: URL;
}

export interface UiServer {
  readonly port: number;
  /** `http://127.0.0.1:<port>/#t=<token>`; the token works once. */
  readonly url: string;
  readonly closed: Promise<void>;
  close(): void;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}

const STATUS_FOR_CODE: Readonly<Record<string, number>> = {
  INVALID_INPUT: 400,
  REFUSED: 422,
  CHANGED: 409,
  TOO_LONG: 422,
  PROVIDER_UNAVAILABLE: 503,
  SETTINGS_CHANGED: 409,
  NOT_FOUND: 404,
  BODY_CHANGED: 409,
  ALREADY_EXISTS: 409,
  NOT_IN_HISTORY: 409,
  GIT_UNAVAILABLE: 409,
  GIT_FAILED: 500,
  HISTORY_UNCERTAIN: 500,
  INVALID_RECORD: 422,
  LOCK_TIMEOUT: 503,
};

function sameSecret(given: unknown, expected: string | null): boolean {
  if (typeof given !== "string" || expected === null) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function newSecret(): string {
  return randomBytes(32).toString("base64url");
}

function isJson(contentType: string | undefined): boolean {
  return (
    contentType?.split(";")[0]?.trim().toLowerCase() === "application/json"
  );
}

async function readJson(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, "TOO_LARGE");
    chunks.push(chunk);
  }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (typeof value === "object" && value !== null && !Array.isArray(value))
      return value;
  } catch {
    // fall through
  }
  throw new HttpError(400, "INVALID_INPUT");
}

function field(
  body: Record<string, unknown>,
  name: string,
  valid: (value: string) => boolean,
): string | undefined {
  const value = body[name];
  if (value === undefined || value === "") return undefined;
  if (typeof value !== "string" || !valid(value))
    throw new HttpError(400, "INVALID_INPUT");
  return value;
}

function required(
  body: Record<string, unknown>,
  name: string,
  valid: (value: string) => boolean,
): string {
  const value = field(body, name, valid);
  if (value === undefined) throw new HttpError(400, "INVALID_INPUT");
  return value;
}

function integer(
  body: Record<string, unknown>,
  name: string,
  min: number,
  max: number,
): number | undefined {
  const value = body[name];
  if (value === undefined) return undefined;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < min ||
    value > max
  )
    throw new HttpError(400, "INVALID_INPUT");
  return value;
}

/** Optional `limit` (1..200) and `offset` (0..100000); null when neither is given. */
function page(
  body: Record<string, unknown>,
  defaultLimit: number,
): { limit: number; offset: number } | null {
  const limit = integer(body, "limit", 1, 200);
  const offset = integer(body, "offset", 0, 100_000);
  if (limit === undefined && offset === undefined) return null;
  return { limit: limit ?? defaultLimit, offset: offset ?? 0 };
}

function sinceArg(body: Record<string, unknown>) {
  const stamp = field(body, "since", (s) => s.length <= 40);
  if (!stamp) return undefined;
  try {
    const iso = resolveTimeArg(stamp, Date.now());
    if (/^\d{4}-\d{2}-\d{2}/u.test(iso) && Number.isFinite(Date.parse(iso)))
      return iso;
  } catch {
    /* Invalid dates and relative intervals. */
  }
  throw new HttpError(400, "INVALID_INPUT");
}

/** The port changes between launches. Keep a visit timestamp with the disposable index. */
async function visit(store: string) {
  const dir = path.join(store, ".index");
  const file = path.join(dir, "ui-visit");
  const fallback = { since: "7d", returning: false };
  try {
    if (!(await fs.lstat(dir)).isDirectory()) return fallback;
    const prior = await fs.lstat(file).catch(() => null);
    if (prior && !prior.isFile()) return fallback;
    const now = new Date();
    if (prior) await fs.utimes(file, now, now);
    else await fs.writeFile(file, "", { flag: "wx" });
    if (prior && prior.mtime < now)
      return { since: prior.mtime.toISOString(), returning: true };
  } catch {
    /* A read only store still has a useful home. */
  }
  return fallback;
}

export async function startUiServer(
  options: UiServerOptions,
): Promise<UiServer> {
  const { store } = options;
  const launchVersion = packageVersion();
  const installedUpdate = (version = packageVersion()) =>
    !options.demo && isNewer(version, launchVersion) ? version : null;
  const git = options.git ?? createStoreGit();
  const staticDir = options.staticDir ?? new URL("../../ui/", import.meta.url);
  const files = new Map<string, Buffer>();
  for (const [, [name]] of Object.entries(STATIC_FILES))
    files.set(name, await fs.readFile(new URL(name, staticDir)));
  const ask = createAsk({
    store,
    configPath: options.askConfigPath,
    fetch: options.providerFetch,
    libraryPrompt: await fs.readFile(
      new URL("ask-prompt.txt", staticDir),
      "utf8",
    ),
  });
  let lastVisit: ReturnType<typeof visit> | undefined;
  // The page's parallel reads share one checked index connection (see shareReadonlyIndex).
  const unshareIndex = await shareReadonlyIndex(store);

  let urlToken: string | null = newSecret();
  let session: string | null = null;
  let host = "";
  let origin = "";

  type Body = Record<string, unknown>;
  const routes: Readonly<Record<string, (body: Body) => Promise<unknown>>> = {
    "/api/overview": async () => ({
      ...(await readStoreStatus(store, git, true)),
      ...(options.demo ? { demo: true } : {}),
    }),
    "/api/ask/visit": () => (lastVisit ??= visit(store)),
    "/api/first-handoff": () => firstHandoffView(store, options.demo === true),
    "/api/first-handoff/dismiss": () => dismissFirstHandoff(store),
    "/api/ask/settings": () => ask.settings(),
    "/api/ask/configure": (body) => ask.configure(body),
    "/api/ask/preview": (body) => ask.preview(body),
    "/api/handoff/latest": () => latestHandoffView(store),
    "/api/handoff": (b) => {
      const branch = field(b, "branch", (v) => v.length > 0 && v.length <= 255);
      return handoffView(
        store,
        required(b, "project", isValidSlug),
        branch === undefined ? undefined : branchStamp(branch),
      );
    },
    "/api/decisions": (b) =>
      decisionHistory(store, required(b, "project", isValidSlug), sinceArg(b)),
    // Left in place scans every note, so Review asks for it only on request.
    "/api/held": async (b) => {
      const p = page(b, 50);
      if (
        b.includeLeftInPlace !== undefined &&
        typeof b.includeLeftInPlace !== "boolean"
      )
        throw new HttpError(400, "INVALID_INPUT");
      const items = await listHeld(store);
      const leftInPlace =
        b.includeLeftInPlace === true ? await listLeftInPlace(store) : [];
      if (p === null) return { items, leftInPlace };
      const end = p.offset + p.limit;
      return {
        items: items.slice(p.offset, end),
        leftInPlace,
        total: items.length,
        nextOffset: end < items.length ? end : null,
      };
    },
    "/api/left-in-place": async () => ({ items: await listLeftInPlace(store) }),
    "/api/held/get": (b) => heldDetail(store, required(b, "id", isValidId)),
    "/api/memories": (b) => {
      const status = field(
        b,
        "status",
        (v) => v === "active" || v === "flagged",
      );
      if (
        b.tags !== undefined &&
        (!Array.isArray(b.tags) ||
          b.tags.length > 10 ||
          !b.tags.every((t) => typeof t === "string" && isValidTag(t)))
      )
        throw new HttpError(400, "INVALID_INPUT");
      return listMemories(store, {
        tags: b.tags as string[] | undefined,
        since: sinceArg(b),
        project: field(b, "project", isValidSlug),
        writer: field(b, "writer", isValidWriter),
        status: status as "active" | "flagged" | undefined,
        tag: field(b, "tag", isValidTag),
        query: field(b, "query", (v) => v.length <= 500),
        cursor: field(b, "cursor", (v) => v.length <= 2000),
      });
    },
    "/api/memories/get": (b) =>
      memoryDetail(store, required(b, "id", isValidId)),
    "/api/approve": (b) =>
      approveHeld(
        store,
        required(b, "id", isValidId),
        required(b, "bodySha256", (v) => HASH.test(v)),
        { git },
      ),
    "/api/reject": (b) =>
      rejectHeld(
        store,
        required(b, "id", isValidId),
        required(b, "bodySha256", (v) => HASH.test(v)),
        { git },
      ),
    "/api/delete": (b) => {
      const { older = [] } = b;
      if (
        !Array.isArray(older) ||
        !older.every((v) => typeof v === "string" && isValidId(v))
      )
        throw new HttpError(400, "INVALID_INPUT");
      return deleteMemory(
        store,
        required(b, "id", isValidId),
        required(b, "bodySha256", (v) => HASH.test(v)),
        { git, older },
      );
    },
    "/api/rebuild": () =>
      withWriteLock(store, async (lock) => {
        await lock.assertHeld();
        return rebuildIndex(store, {
          git,
          assertWriteLock: () => lock.assertHeld(),
        });
      }),
    "/api/tools": () =>
      options.demo ? demoToolsInfo(store) : toolsInfo(store),
    // Allow, in Review or Tools: only for an app setup found that permissions.yaml
    // does not list yet, so the page can never grant an app the user has not installed.
    "/api/allow-tool": async (b) => {
      const id = required(b, "id", (v) => /^[a-z0-9-]{1,40}$/u.test(v));
      // The demo allows only its own fictional waiting app, on its temporary store.
      const info = options.demo
        ? await demoToolsInfo(store)
        : await toolsInfo(store);
      const row = info.rows.find((r) => r.id === id);
      if (info.error || !row || !row.configFound || row.listed)
        throw new HttpError(400, "INVALID_INPUT");
      return withWriteLock(store, async () => {
        const file = permissionsFilePath(store);
        const next = addClientWithFullAccess(
          await fs.readFile(file, "utf8"),
          id,
        );
        if (next === null) throw new HttpError(409, "PERMISSIONS_UNREADABLE");
        await writeFileAtomic(file, next, { replacing: true });
        return { allowed: id };
      });
    },
    // The Connect apps button: the same steps as `memoir setup`, aimed at this store.
    "/api/connect": async () => {
      if (options.demo) throw new HttpError(400, "DEMO");
      let text = "";
      const sink = { write: (chunk: string) => ((text += chunk), true) };
      const code = await runSetup([], {
        existingStoreOnly: true,
        env: { ...process.env, MEMOIR_HOME: store },
        stdout: sink,
        stderr: sink,
      });
      return { ok: code === 0, lines: text.split(/\r?\n/u).filter(Boolean) };
    },
    // Quality and Timeline only read the index; neither takes the write lock.
    "/api/quality": (b) => {
      if (
        b.includeDuplicateNotes !== undefined &&
        typeof b.includeDuplicateNotes !== "boolean"
      )
        throw new HttpError(400, "INVALID_INPUT");
      return qualityView(
        store,
        field(b, "project", isValidSlug),
        b.includeDuplicateNotes === true,
      );
    },
    "/api/timeline": async (b) => {
      const since = field(b, "since", (v) => {
        if (v.length > 64) return false;
        const iso = resolveTimeArg(v, Date.now());
        return (
          /^\d{4}-\d{2}-\d{2}/u.test(iso) && !Number.isNaN(Date.parse(iso))
        );
      });
      const project = field(b, "project", isValidSlug);
      const branch = field(b, "branch", (v) => v.length <= 200);
      const writer = field(b, "writer", isValidWriter);
      const cursor = field(b, "cursor", (v) => v.length <= 2000);
      const result = await timelineView(store, {
        ...(project !== undefined ? { project } : {}),
        ...(branch !== undefined ? { branch: branchStamp(branch) } : {}),
        ...(writer !== undefined ? { writer } : {}),
        ...(since !== undefined
          ? { since: resolveTimeArg(since, Date.now()) }
          : {}),
        ...(cursor !== undefined ? { cursor } : {}),
        limit: integer(b, "limit", 1, 200) ?? 30,
      });
      if (result === null) throw new HttpError(400, "INVALID_INPUT");
      return result;
    },
    "/api/projects": async (b) => {
      const p = page(b, 50);
      if (p === null) return { items: (await listProjectPage(store)).items };
      const { items, total } = await listProjectPage(store, p);
      const end = p.offset + items.length;
      return { items, total, nextOffset: end < total ? end : null };
    },
    "/api/projects/context": (b) =>
      projectContextText(store, required(b, "project", isValidSlug)),
    "/api/add": (b) =>
      addNote(
        store,
        git,
        required(b, "project", isValidSlug),
        required(b, "text", (v) => v.length <= 100_000),
      ),
    "/api/instruct": (b) =>
      addInstruction(
        store,
        git,
        required(b, "project", isValidSlug),
        required(b, "text", (v) => v.length <= 100_000),
      ),
    "/api/confirm-instruction": (b) =>
      confirmInstruction(
        store,
        required(b, "id", isValidId),
        required(b, "bodySha256", (v) => HASH.test(v)),
        { git },
      ),
    "/api/edit": (b) =>
      editNote(
        store,
        git,
        required(b, "id", isValidId),
        required(b, "bodySha256", (v) => HASH.test(v)),
        required(b, "text", (v) => v.length <= 100_000),
      ),
    "/api/fine": (b) =>
      markFine(
        store,
        required(b, "id", isValidId),
        required(b, "bodySha256", (s) => HASH.test(s)),
        { git, reviewHash: required(b, "reviewHash", (s) => HASH.test(s)) },
      ),
    "/api/merge": (b) =>
      mergeNotes(
        store,
        git,
        required(b, "id", isValidId),
        required(b, "bodySha256", (s) => HASH.test(s)),
        required(b, "otherId", isValidId),
        required(b, "otherSha256", (s) => HASH.test(s)),
        required(b, "text", (s) => s.length <= 100_000),
      ),
    // Keep both, in Review: remembered by the two texts, so an edit brings the pair back.
    "/api/keep-both": async (b) => {
      const id = required(b, "id", isValidId);
      const otherId = required(b, "otherId", isValidId);
      const hashes = [
        required(b, "bodySha256", (v) => HASH.test(v)),
        required(b, "otherSha256", (v) => HASH.test(v)),
      ] as const;
      if (id === otherId) throw new HttpError(400, "INVALID_INPUT");
      const current = await Promise.all(
        [id, otherId].map(
          async (n) => (await memoryDetail(store, n)).bodySha256,
        ),
      );
      if (current[0] !== hashes[0] || current[1] !== hashes[1])
        throw new HttpError(409, "CHANGED");
      await withWriteLock(store, () =>
        recordKeptPair(store, hashes[0], hashes[1]),
      );
      return { kept: true };
    },
    // Everything Review lists, for the sidebar badge. /api/overview stays as pinned.
    "/api/waiting": () => waitingCount(store, options.demo === true),
    // D-122: the server asks GitHub (at most daily); the page itself never goes online.
    "/api/update": async (b) => {
      if (options.demo)
        return {
          current: launchVersion,
          latest: null,
          available: false,
          enabled: false,
          canCheck: false,
          checkedAt: null,
          installedVersion: null,
        };
      const explicit = b.checkNow === true;
      const status = await checkForUpdate({ force: explicit, explicit });
      return {
        ...status,
        current: launchVersion,
        installedVersion: installedUpdate(status.current),
      };
    },
    [UPDATE_VERSION_ROUTE]: async () => ({
      installedVersion: installedUpdate(),
    }),
    // Update now, from the page: runs `memoir update` (install, then setup) and waits.
    "/api/update/install": async () => {
      if (options.demo) throw new HttpError(400, "DEMO");
      const entry = process.argv[1];
      if (!entry) throw new HttpError(500, "INTERNAL");
      const run = promisify(execFile);
      try {
        const { stdout } = await run(process.execPath, [entry, "update"], {
          env: { ...process.env, MEMOIR_HOME: store },
          timeout: 5 * 60 * 1000,
          maxBuffer: 4 * 1024 * 1024,
          windowsHide: true,
        });
        return {
          ok: true,
          installedVersion: installedUpdate(),
          uploadClaudePlugin: stdout
            .split(/\r?\n/u)
            .includes(CLAUDE_PLUGIN_REUPLOAD),
          log: stdout.slice(-2000),
        };
      } catch (error) {
        const e = error as { code?: unknown; stdout?: string; stderr?: string };
        return {
          ok: false,
          upToDate: e.code === 2,
          // Set when the package installed but setup could not reconnect every app.
          installedVersion: installedUpdate(),
          log: `${e.stdout ?? ""}${e.stderr ?? ""}`.slice(-2000),
        };
      }
    },
    // Save the Claude plugin to Downloads (as setup does) so the page needs no download link.
    "/api/claude-plugin": async () => {
      if (options.demo) throw new HttpError(400, "DEMO");
      const plugin = await saveClaudePlugin(currentLaunchCommand(), store);
      return { path: plugin.path };
    },
    "/api/update/settings": async (b) => {
      if (options.demo) throw new HttpError(400, "DEMO");
      if (typeof b.enabled !== "boolean")
        throw new HttpError(400, "INVALID_INPUT");
      const status = await setUpdateCheck(b.enabled);
      return {
        ...status,
        current: launchVersion,
        installedVersion: installedUpdate(status.current),
      };
    },
    "/api/pin": (b) =>
      pinNote(
        store,
        git,
        required(b, "id", isValidId),
        required(b, "bodySha256", (v) => HASH.test(v)),
      ),
    "/api/activity": async (b) => {
      const p = page(b, 60);
      if (p === null) return { items: await activity(store) };
      const rows = await activity(store, { ...p, limit: p.limit + 1 });
      const items = rows.slice(0, p.limit);
      return {
        items,
        nextOffset: rows.length > p.limit ? p.offset + items.length : null,
      };
    },
  };

  function send(res: http.ServerResponse, status: number, body: unknown): void {
    const text = JSON.stringify(body);
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": Buffer.byteLength(text),
    });
    res.end(text);
  }

  async function api(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string,
  ): Promise<void> {
    if (req.method !== "POST") throw new HttpError(405, "METHOD_NOT_ALLOWED");
    // Every API call is a write in the browser's eyes, so every one needs our Origin.
    if (req.headers.origin !== origin) throw new HttpError(403, "FORBIDDEN");
    const site = req.headers["sec-fetch-site"];
    if (site !== undefined && site !== "same-origin")
      throw new HttpError(403, "FORBIDDEN");
    if (!isJson(req.headers["content-type"]))
      throw new HttpError(415, "UNSUPPORTED_MEDIA_TYPE");

    if (pathname === "/api/session") {
      const body = (await readJson(req)) as Body;
      if (!sameSecret(body.token, urlToken))
        throw new HttpError(403, "FORBIDDEN");
      urlToken = null; // single use
      session = newSecret();
      touch();
      send(res, 200, { session });
      return;
    }
    if (!sameSecret(req.headers["x-memoir-session"], session))
      throw new HttpError(401, "NO_SESSION");
    // Only the page's own authenticated calls count as use; any website can reach 127.0.0.1.
    if (pathname !== UPDATE_VERSION_ROUTE && pathname !== "/api/first-handoff")
      touch();
    if (pathname === "/api/ask")
      return ask.stream((await readJson(req)) as Body, res);
    const route = routes[pathname];
    if (route === undefined) throw new HttpError(404, "NOT_FOUND");
    const body = (await readJson(req)) as Body;
    send(res, 200, await route(body));
  }

  async function handle(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    for (const [name, value] of SECURITY_HEADERS) res.setHeader(name, value);
    try {
      if (req.headers.host !== host) throw new HttpError(403, "FORBIDDEN");
      if (req.method === "OPTIONS") throw new HttpError(403, "FORBIDDEN");
      const pathname = (req.url ?? "/").split("?")[0]!;
      if (pathname.startsWith("/api/")) return await api(req, res, pathname);
      if (req.method !== "GET") throw new HttpError(405, "METHOD_NOT_ALLOWED");
      const entry = STATIC_FILES[pathname];
      if (entry === undefined) throw new HttpError(404, "NOT_FOUND");
      const bytes = files.get(entry[0])!;
      res.writeHead(200, {
        "Content-Type": entry[1],
        "Content-Length": bytes.length,
      });
      res.end(bytes);
    } catch (error) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (error instanceof HttpError)
        return send(res, error.status, { error: { code: error.code } });
      const candidate = (error as { code?: unknown })?.code;
      const code =
        typeof candidate === "string" &&
        Object.hasOwn(STATUS_FOR_CODE, candidate)
          ? candidate
          : error instanceof UserActionError
            ? error.code
            : "INTERNAL";
      // Library messages name ids and folders only, never memory text.
      const message =
        error instanceof UserActionError ? error.message : undefined;
      send(res, STATUS_FOR_CODE[code] ?? 500, {
        error: { code, ...(message ? { message } : {}) },
      });
    }
  }

  const server = http.createServer((req, res) => void handle(req, res));
  // No WebSockets or other protocol switches.
  server.on("upgrade", (_req, socket) => socket.destroy());
  server.on("connect", (_req, socket) => socket.destroy());

  let idle: NodeJS.Timeout | undefined;
  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => (resolveClosed = resolve));
  const close = (): void => {
    clearTimeout(idle);
    unshareIndex();
    server.close(() => resolveClosed());
    server.closeAllConnections();
  };
  function touch(): void {
    clearTimeout(idle);
    idle = setTimeout(close, options.idleMs ?? IDLE_MS);
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  }).catch((error: unknown) => {
    unshareIndex();
    throw error;
  });
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("server has no port");
  host = `127.0.0.1:${address.port}`;
  origin = `http://${host}`;
  touch();
  return {
    port: address.port,
    url: `${origin}/#t=${urlToken}`,
    closed,
    close,
  };
}
