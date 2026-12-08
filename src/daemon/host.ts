import { isIndexMetaCompatibleSync } from "../index/meta.js";
import { resolveIndexSafety } from "../index/safety.js";
import { PACKAGE_SAFETY_CONFIG } from "../safety/config.js";
import { ToolContext } from "../tools/context.js";
import { isToolName } from "../tools/definitions.js";
import { dispatchToolCall } from "../tools/dispatch.js";
import { toolFailure } from "../tools/errors.js";
import { packageVersion } from "../version.js";
import { startDaemonServer } from "./server.js";

const DEFAULT_DAEMON_IDLE_MS = 150;
const MIN_INITIAL_IDLE_MS = 5_000;
const DEFAULT_BG_VERIFY_DELAY_MS = 30_000;

function resolveNonNegativeEnvMs(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

/**
 * Runs the shared per-store Memoir background daemon (D-91 / D-105).
 * Exits cleanly with status 0 if another daemon already holds the store lock
 * or once all connected shims disconnect and the idle timer elapses.
 */
export async function runStoreDaemon(storePath: string): Promise<void> {
  const context = new ToolContext(storePath);
  const idleTimeoutMs = resolveNonNegativeEnvMs(
    "MEMOIR_DAEMON_IDLE_MS",
    DEFAULT_DAEMON_IDLE_MS,
  );
  const initialIdleTimeoutMs =
    idleTimeoutMs === 0 ? 0 : Math.max(idleTimeoutMs, MIN_INITIAL_IDLE_MS);
  const bgVerifyDelayMs = resolveNonNegativeEnvMs(
    "MEMOIR_BG_VERIFY_DELAY_MS",
    DEFAULT_BG_VERIFY_DELAY_MS,
  );
  const { safetyRulesVersion } = resolveIndexSafety(PACKAGE_SAFETY_CONFIG);

  let closing = false;
  const needsStartupReconcile = !isIndexMetaCompatibleSync(
    storePath,
    safetyRulesVersion,
  );
  let startupReconcile: Promise<void> | undefined;
  let startupReconciled = !needsStartupReconcile;
  const reconcileAtStartup = () => {
    if (!startupReconciled) {
      startupReconcile ??= context
        .run(() => context.start())
        .then(
          () => {
            startupReconciled = true;
          },
          (err: unknown) => {
            startupReconcile = undefined;
            throw err;
          },
        );
    }
    return startupReconcile;
  };
  let bgVerifyRan = needsStartupReconcile;
  let bgVerifyTimer: NodeJS.Timeout | undefined;
  const resetBgVerifyTimer = () => {
    if (bgVerifyRan || closing || bgVerifyDelayMs <= 0) return;
    if (bgVerifyTimer !== undefined) {
      clearTimeout(bgVerifyTimer);
    }
    bgVerifyTimer = setTimeout(() => {
      bgVerifyTimer = undefined;
      if (closing || bgVerifyRan) return;
      bgVerifyRan = true;
      void context
        .run(async () => {
          if (closing) return;
          await context.start();
        })
        .catch(() => {});
    }, bgVerifyDelayMs);
    bgVerifyTimer.unref();
  };

  let daemon;
  try {
    daemon = await startDaemonServer({
      storePath,
      version: packageVersion(),
      safetyRulesVersion,
      idleTimeoutMs,
      initialIdleTimeoutMs,
      // ToolContext + withOsWriteLock already FIFO-serialize critical write
      // sections while allowing read-only save pre-work (permissions, scoring)
      // to overlap across concurrent writers.
      isMutatingTool: () => false,
      onToolCall: async (session, name, args, emitStderr) => {
        await reconcileAtStartup();
        resetBgVerifyTimer();
        return isToolName(name)
          ? dispatchToolCall(context, name, args, {
              client: session.client,
              projectDirs: session.projectDirs,
              onDiagnostic: emitStderr,
            })
          : toolFailure("INVALID_INPUT");
      },
      onBeforeCleanup: async () => {
        closing = true;
        if (bgVerifyTimer !== undefined) {
          clearTimeout(bgVerifyTimer);
          bgVerifyTimer = undefined;
        }
        await context.close();
      },
    });
  } catch (error) {
    await context.close().catch(() => {});
    if (error instanceof Error && error.message === "DAEMON_ALREADY_RUNNING") {
      return;
    }
    throw error;
  }

  void reconcileAtStartup()?.catch(() => {});

  // D-94 / Review #8: schedule one non-blocking background full verify + disk
  // reconciliation once the daemon is genuinely idle so in-place external edits
  // and latent corruption never remain undetected indefinitely.
  resetBgVerifyTimer();

  const shutdown = () => {
    closing = true;
    if (bgVerifyTimer !== undefined) {
      clearTimeout(bgVerifyTimer);
      bgVerifyTimer = undefined;
    }
    void daemon.close();
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  try {
    await daemon.closed;
  } finally {
    closing = true;
    if (bgVerifyTimer !== undefined) {
      clearTimeout(bgVerifyTimer);
      bgVerifyTimer = undefined;
    }
    process.off("SIGINT", shutdown);
    process.off("SIGTERM", shutdown);
  }
}
