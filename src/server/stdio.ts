import { spawn } from "node:child_process";
import fsSync from "node:fs";
import path from "node:path";
import type { DaemonClient } from "../daemon/client.js";
import { endpointFilePath } from "../daemon/protocol.js";
import { isIndexMetaCompatibleSync } from "../index/meta.js";
import { indexFilePath } from "../index/paths.js";
import { resolveIndexSafety } from "../index/safety.js";
import { PACKAGE_SAFETY_CONFIG } from "../safety/config.js";
import type { ToolContext } from "../tools/context.js";
import { isToolName } from "../tools/definitions.js";
import { isValidClientIdentity } from "../tools/identity.js";
import { packageVersion } from "../version.js";
import { startFastStdio } from "./fast-stdio.js";

const TINY_STORE_ALWAYS_SYNC_BYTES = 136 * 1024;
const SMALL_STORE_INDEX_BYTES = 512 * 1024;
const DAEMON_WRITE_WAIT_MS = 500;
const DAEMON_SPAWN_DEFER_MS = 30;
const MAX_TRACKED_DIRECT_CURSORS = 256;
const DEFAULT_BG_VERIFY_DELAY_MS = 30_000;
const BLOCKED_DAEMON_EXEC_FLAGS = new Set([
  "--inspect",
  "--inspect-brk",
  "--inspect-port",
  "--eval",
  "-e",
  "--print",
  "-p",
  "--input-type",
]);

function isRegularFileSync(filePath: string): boolean {
  try {
    return fsSync.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Checks in O(P) (~0.15 ms) whether a small existing store has newer directory
 * entries under `projects/` than its index file. Large compatible stores
 * skip the directory scan so cold start stays under 200 ms (D-94 / D-105).
 */
function needsSmallStoreStartupReconcileSync(storePath: string): boolean {
  let idxStat: fsSync.BigIntStats;
  try {
    idxStat = fsSync.statSync(indexFilePath(storePath), { bigint: true });
  } catch {
    return true;
  }
  if (!idxStat.isFile()) return true;
  if (idxStat.size <= BigInt(TINY_STORE_ALWAYS_SYNC_BYTES)) return true;
  const { safetyRulesVersion } = resolveIndexSafety(PACKAGE_SAFETY_CONFIG);
  if (!isIndexMetaCompatibleSync(storePath, safetyRulesVersion)) return true;
  if (idxStat.size > BigInt(SMALL_STORE_INDEX_BYTES)) return false;

  let indexMtimeNs = idxStat.mtimeNs;
  try {
    const walStat = fsSync.statSync(`${indexFilePath(storePath)}-wal`, {
      bigint: true,
    });
    if (walStat.isFile() && walStat.mtimeNs > indexMtimeNs) {
      indexMtimeNs = walStat.mtimeNs;
    }
  } catch {
    // No WAL sidecar yet.
  }

  const projectsRoot = path.join(storePath, "projects");
  let rootStat: fsSync.BigIntStats;
  try {
    rootStat = fsSync.statSync(projectsRoot, { bigint: true });
  } catch {
    return false;
  }
  if (!rootStat.isDirectory()) return false;
  if (rootStat.mtimeNs > indexMtimeNs) return true;

  try {
    const entries = fsSync.readdirSync(projectsRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const subStat = fsSync.statSync(path.join(projectsRoot, entry.name), {
        bigint: true,
      });
      if (subStat.mtimeNs > indexMtimeNs) return true;
    }
  } catch {
    return false;
  }
  return false;
}

function collectSessionProjectDirs(): string[] {
  const dirs: string[] = [];
  if (process.env.MEMOIR_PROJECT_DIR) dirs.push(process.env.MEMOIR_PROJECT_DIR);
  if (process.env.CLAUDE_PROJECT_DIR) dirs.push(process.env.CLAUDE_PROJECT_DIR);
  dirs.push(process.cwd());
  return dirs;
}

function filterDaemonExecArgv(argv: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    const flag = arg.split("=", 1)[0]!;
    if (BLOCKED_DAEMON_EXEC_FLAGS.has(flag)) {
      if (!arg.includes("=") && (flag === "-e" || flag === "-p" || flag === "--eval" || flag === "--print" || flag === "--input-type")) {
        i += 1;
      }
      continue;
    }
    out.push(arg);
  }
  return out;
}

function spawnDetachedDaemon(storePath: string): void {
  const scriptPath = process.argv[1];
  const hasScript =
    typeof scriptPath === "string" &&
    /\.(?:[cm]?js|[cm]?ts)$/i.test(scriptPath) &&
    isRegularFileSync(scriptPath);
  const spawnArgs = hasScript
    ? [...filterDaemonExecArgv(process.execArgv), scriptPath, "__daemon", "--store", storePath]
    : ["__daemon", "--store", storePath];

  // Strip client-specific env so the shared daemon always binds identity per pipe handshake.
  const env = { ...process.env };
  delete env.MEMOIR_CLIENT;
  delete env.MEMOIR_PROJECT_DIR;
  delete env.CLAUDE_PROJECT_DIR;

  try {
    const child = spawn(process.execPath, spawnArgs, {
      env,
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.on("error", () => {});
    child.unref();
  } catch {
    // Direct ToolContext fallback remains available if daemon spawn fails.
  }
}

function logDaemonErrorCodeIfNeeded(result: unknown): void {
  if (
    typeof result === "object" &&
    result !== null &&
    "isError" in result &&
    (result as { isError?: unknown }).isError === true
  ) {
    const sc = (result as { structuredContent?: unknown }).structuredContent;
    if (typeof sc === "object" && sc !== null && "error" in sc) {
      const err = (sc as { error?: unknown }).error;
      if (
        typeof err === "object" &&
        err !== null &&
        "code" in err &&
        typeof (err as { code?: unknown }).code === "string"
      ) {
        const code = (err as { code: string }).code;
        if (code !== "SECRET_DETECTED") {
          process.stderr.write(`[memoir] ${code}\n`);
        }
      }
    }
  }
}

function extractNextCursor(result: unknown): string | null {
  if (typeof result !== "object" || result === null) return null;
  const sc = (result as { structuredContent?: unknown }).structuredContent;
  if (typeof sc !== "object" || sc === null || !("next_cursor" in sc)) {
    return null;
  }
  const cursor = (sc as { next_cursor?: unknown }).next_cursor;
  return typeof cursor === "string" && cursor.length > 0 ? cursor : null;
}

function extractRequestCursor(args: unknown): string | null {
  if (typeof args !== "object" || args === null || !("cursor" in args)) {
    return null;
  }
  const cursor = (args as { cursor?: unknown }).cursor;
  return typeof cursor === "string" && cursor.length > 0 ? cursor : null;
}

export async function serve(storePath: string): Promise<void> {
  const version = packageVersion();
  const envClient = process.env.MEMOIR_CLIENT;
  const daemonAllowed =
    process.env.MEMOIR_NO_DAEMON !== "1" && isValidClientIdentity(envClient);

  let directContext: ToolContext | null = null;
  let directContextPromise: Promise<ToolContext> | null = null;
  let dispatchModulePromise: Promise<typeof import("../tools/dispatch.js")> | null = null;
  let daemonClient: DaemonClient | null = null;
  let daemonConnectPromise: Promise<DaemonClient | null> | null = null;
  let daemonStartTimer: NodeJS.Timeout | undefined;
  let bgVerifyTimer: NodeJS.Timeout | undefined;
  let stopping = false;

  // Track cursors minted by directContext so page 2 stays on directContext even if
  // the background daemon connects between page 1 and page 2.
  const directCursors = new Set<string>();
  const rememberDirectCursor = (cursor: string | null) => {
    if (!cursor) return;
    directCursors.add(cursor);
    if (directCursors.size > MAX_TRACKED_DIRECT_CURSORS) {
      const oldest = directCursors.values().next().value;
      if (oldest !== undefined) directCursors.delete(oldest);
    }
  };

  const getDirectContext = (): Promise<ToolContext> => {
    if (directContext) return Promise.resolve(directContext);
    if (!directContextPromise) {
      directContextPromise = import("../tools/context.js").then(
        ({ ToolContext: ToolContextCtor }) => {
          directContext = new ToolContextCtor(storePath);
          return directContext;
        },
      );
    }
    return directContextPromise;
  };

  const getDispatch = () => {
    if (!dispatchModulePromise) {
      dispatchModulePromise = import("../tools/dispatch.js");
    }
    return dispatchModulePromise;
  };

  const connectOrSpawnDaemon = async (): Promise<DaemonClient | null> => {
    if (stopping || !daemonAllowed || !isValidClientIdentity(envClient)) {
      return null;
    }
    if (!isRegularFileSync(indexFilePath(storePath))) {
      return null;
    }
    const { connectToDaemon } = await import("../daemon/client.js");
    if (stopping) return null;

    const { safetyRulesVersion } = resolveIndexSafety(PACKAGE_SAFETY_CONFIG);
    const projectDirs = collectSessionProjectDirs();
    const tryConnect = () =>
      connectToDaemon({
        storePath,
        version,
        safetyRulesVersion,
        client: envClient,
        projectDirs,
        connectTimeoutMs: 1_000,
        onStderr: (line) => {
          process.stderr.write(line);
        },
        onDisconnect: () => {
          if (daemonClient && !daemonClient.isConnected()) {
            daemonClient = null;
          }
        },
      });

    const existing = await tryConnect();
    if (existing) {
      if (stopping) {
        existing.close();
        return null;
      }
      daemonClient = existing;
      return existing;
    }

    if (stopping) return null;
    spawnDetachedDaemon(storePath);

    // Retry briefly as the detached daemon starts and publishes endpoint.json.
    for (const delayMs of [15, 20, 25, 30, 40, 50, 65, 85, 110]) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      if (stopping) return null;
      if (!isRegularFileSync(endpointFilePath(storePath))) continue;
      const connected = await tryConnect();
      if (connected) {
        if (stopping) {
          connected.close();
          return null;
        }
        daemonClient = connected;
        return connected;
      }
    }
    return null;
  };

  const ensureDaemonConnecting = () => {
    if (!daemonAllowed || daemonClient || daemonConnectPromise || stopping) {
      return;
    }
    daemonConnectPromise = connectOrSpawnDaemon()
      .catch(() => null)
      .finally(() => {
        daemonConnectPromise = null;
      });
  };

  // Reconcile incompatible indexes and externally modified small stores
  // before serving requests. Compatible warm stores defer opening (D-94).
  const ranStartupSync = needsSmallStoreStartupReconcileSync(storePath);
  if (ranStartupSync) {
    const ctx = await getDirectContext();
    await ctx.start();
  }

  const bgVerifyDelayMs = (() => {
    const raw = process.env.MEMOIR_BG_VERIFY_DELAY_MS;
    if (raw === undefined) return DEFAULT_BG_VERIFY_DELAY_MS;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed >= 0
      ? parsed
      : DEFAULT_BG_VERIFY_DELAY_MS;
  })();

  let directBgVerified = false;
  const scheduleDirectBgVerify = () => {
    if (
      ranStartupSync ||
      directBgVerified ||
      bgVerifyDelayMs <= 0 ||
      stopping ||
      daemonClient !== null ||
      !isRegularFileSync(indexFilePath(storePath))
    ) {
      return;
    }
    if (bgVerifyTimer !== undefined) {
      clearTimeout(bgVerifyTimer);
    }
    // D-94 / Review #8: idle-resetting background reconcile/verify in direct mode.
    bgVerifyTimer = setTimeout(() => {
      bgVerifyTimer = undefined;
      if (stopping || daemonClient !== null || directBgVerified) return;
      directBgVerified = true;
      void getDirectContext()
        .then((ctx) =>
          ctx.run(async () => {
            if (stopping) return;
            await ctx.start();
          }),
        )
        .catch(() => {});
    }, bgVerifyDelayMs);
    bgVerifyTimer.unref();
  };

  let stdio: ReturnType<typeof startFastStdio> | undefined;
  const stop = () => {
    stopping = true;
    if (daemonStartTimer !== undefined) {
      clearTimeout(daemonStartTimer);
      daemonStartTimer = undefined;
    }
    if (bgVerifyTimer !== undefined) {
      clearTimeout(bgVerifyTimer);
      bgVerifyTimer = undefined;
    }
    stdio?.close();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);

  try {
    stdio = startFastStdio({
      version,
      onInitialize: () => {
        if (daemonAllowed && isRegularFileSync(indexFilePath(storePath))) {
          if (isRegularFileSync(endpointFilePath(storePath))) {
            // Live daemon endpoint already exists: connect immediately (~2 ms).
            setImmediate(() => ensureDaemonConnecting());
          } else {
            // Pre-warm direct read modules while initialize round-trips so the
            // very first search_memory answers in < 200 ms, then spawn daemon.
            void getDirectContext().catch(() => {});
            void getDispatch().catch(() => {});
            daemonStartTimer = setTimeout(() => {
              daemonStartTimer = undefined;
              ensureDaemonConnecting();
            }, DAEMON_SPAWN_DEFER_MS);
            daemonStartTimer.unref();
          }
        } else {
          scheduleDirectBgVerify();
        }
      },
      onToolCall: async (name, args) => {
        if (!isToolName(name)) {
          const { toolFailure } = await import("../tools/errors.js");
          return toolFailure("INVALID_INPUT");
        }

        const requestCursor =
          name === "get_project" || name === "list_memories"
            ? extractRequestCursor(args)
            : null;
        const pinnedToDirect =
          requestCursor !== null && directCursors.has(requestCursor);

        if (!pinnedToDirect && daemonAllowed) {
          // Clear any already-closed daemon socket before sending so we never
          // treat a pre-existing disconnect as an indeterminate write failure.
          if (daemonClient && !daemonClient.isConnected()) {
            daemonClient.close();
            daemonClient = null;
            ensureDaemonConnecting();
          }
          if (!daemonClient && name === "save_memory") {
            if (daemonStartTimer !== undefined) {
              clearTimeout(daemonStartTimer);
              daemonStartTimer = undefined;
            }
            ensureDaemonConnecting();
            if (daemonConnectPromise) {
              await Promise.race([
                daemonConnectPromise,
                new Promise((resolve) => setTimeout(resolve, DAEMON_WRITE_WAIT_MS)),
              ]);
            }
          }
          // Capture the connection locally so concurrent disconnects cannot
          // null-dereference the shared field (Review #9).
          let activeClient = daemonClient;
          if (activeClient && name === "save_memory") {
            // Confirm the daemon is still alive (~0.15 ms) before sending a
            // mutating write so a dead idle daemon triggers clean reconnect
            // rather than an indeterminate mid-write failure.
            const alive = await activeClient
              .ping()
              .then(() => true, () => false);
            if (!alive) {
              activeClient.close();
              if (daemonClient === activeClient) {
                daemonClient = null;
              }
              ensureDaemonConnecting();
              if (daemonConnectPromise) {
                await Promise.race([
                  daemonConnectPromise,
                  new Promise((resolve) =>
                    setTimeout(resolve, DAEMON_WRITE_WAIT_MS),
                  ),
                ]);
              }
              activeClient = daemonClient;
            }
          }
          if (activeClient && activeClient.isConnected()) {
            try {
              const result = await activeClient.callTool(name, args);
              logDaemonErrorCodeIfNeeded(result);
              return result;
            } catch (err) {
              activeClient.close();
              if (daemonClient === activeClient) {
                daemonClient = null;
              }
              ensureDaemonConnecting();
              const notSent =
                typeof err === "object" &&
                err !== null &&
                "notSent" in err &&
                (err as { notSent?: unknown }).notSent === true;
              // Review #9: never replay a mutating save_memory once bytes were
              // already accepted by a live daemon pipe (indeterminate outcome).
              if (name === "save_memory" && !notSent) {
                const { toolFailure } = await import("../tools/errors.js");
                return toolFailure("INTERNAL");
              }
            }
          }
        }

        const [ctx, { dispatchToolCall }] = await Promise.all([
          getDirectContext(),
          getDispatch(),
        ]);
        scheduleDirectBgVerify();
        const result = await dispatchToolCall(ctx, name, args);
        if (name === "get_project" || name === "list_memories") {
          rememberDirectCursor(extractNextCursor(result));
        }
        return result;
      },
      createSdkServer: async () => {
        const [{ createMemoirServer }, ctx] = await Promise.all([
          import("./mcp-server.js"),
          getDirectContext(),
        ]);
        return createMemoirServer(ctx);
      },
    });

    await stdio.done;
  } finally {
    stopping = true;
    if (daemonStartTimer !== undefined) {
      clearTimeout(daemonStartTimer);
      daemonStartTimer = undefined;
    }
    if (bgVerifyTimer !== undefined) {
      clearTimeout(bgVerifyTimer);
      bgVerifyTimer = undefined;
    }
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    const activeDaemon = daemonClient as DaemonClient | null;
    activeDaemon?.close();
    daemonClient = null;
    const pendingDirect = directContextPromise as Promise<ToolContext> | null;
    if (pendingDirect) {
      const ctx = await pendingDirect.catch(() => null);
      await ctx?.close().catch(() => {});
    }
    process.stdin.destroy();
  }
}
