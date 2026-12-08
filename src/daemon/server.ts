import crypto from "node:crypto";
import fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import {
  acquireSingletonLock,
  OS_LOCK_DIR_NAME,
  type SingletonLockHandle,
} from "../store/os-lock.js";
import {
  buildRandomEndpoint,
  computeClientMac,
  computeServerMac,
  daemonDirPath,
  DAEMON_LOCK_DB_NAME,
  endpointFilePath,
  isValidDaemonClientId,
  isValidEndpointForStore,
  isValidNonce,
  MAX_DAEMON_CONNECTIONS,
  MAX_PREAUTH_FRAME_BYTES,
  MAX_RPC_FRAME_BYTES,
  PREAUTH_TIMEOUT_MS,
  timingSafeHexEqual,
  writeHardenedEndpoint,
  type ClientAuthMessage,
  type ClientHelloMessage,
  type DaemonEndpoint,
  type DaemonRpcRequest,
  type DaemonRpcResponse,
} from "./protocol.js";

export interface DaemonSessionInfo {
  readonly client: string;
  readonly projectDirs: readonly string[];
}

export interface DaemonServerOptions {
  readonly storePath: string;
  readonly version: string;
  readonly safetyRulesVersion: string;
  /** Idle auto-shutdown timeout in ms after clients disconnect (default 5 minutes; 0 disables timer). */
  readonly idleTimeoutMs?: number;
  /** Optional startup grace period in ms before the first client connects (defaults to idleTimeoutMs). */
  readonly initialIdleTimeoutMs?: number;
  readonly maxConnections?: number;
  readonly onToolCall: (
    session: DaemonSessionInfo,
    name: string,
    args: unknown,
    emitStderr: (line: string) => void,
  ) => Promise<unknown> | unknown;
  /** Optional hook to classify whether a tool call mutates state (serialized via FIFO). */
  readonly isMutatingTool?: (name: string) => boolean;
  /** Optional async cleanup run after draining in-flight writes and before releasing the singleton lock. */
  readonly onBeforeCleanup?: () => Promise<void>;
}

export interface RunningDaemon {
  readonly endpoint: DaemonEndpoint;
  readonly closed: Promise<void>;
  activeConnections(): number;
  close(): Promise<void>;
}

const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60 * 1000;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sendJsonLine(socket: net.Socket, payload: unknown): void {
  if (!socket.destroyed && socket.writable) {
    socket.write(`${JSON.stringify(payload)}\n`);
  }
}

async function prepareUnixSocketDir(
  realStore: string,
  endpoint: string,
): Promise<void> {
  if (!isValidEndpointForStore(endpoint, realStore)) {
    throw new Error("DAEMON_DIR_UNSAFE");
  }
  const dir = path.dirname(endpoint);
  const privateTempDir = dir !== daemonDirPath(realStore);
  const dirs = privateTempDir ? [path.dirname(dir), dir] : [dir];
  for (const target of dirs) {
    await fs
      .mkdir(target, { mode: 0o700 })
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
    const stat = await fs.lstat(target);
    if (
      !stat.isDirectory() ||
      stat.isSymbolicLink() ||
      (privateTempDir &&
        (stat.uid !== process.getuid?.() || (stat.mode & 0o7777) !== 0o700))
    ) {
      throw new Error("DAEMON_DIR_UNSAFE");
    }
  }
  if (!privateTempDir) {
    if ((await fs.realpath(dir)) !== dir) throw new Error("DAEMON_DIR_UNSAFE");
    await fs.chmod(dir, 0o700).catch(() => {});
  }
}

/**
 * Shared per-store Memoir background daemon (D-91 / Fable Consultation #3).
 *
 * Security invariants:
 * - Holds `<store>/.lock/daemon.sqlite` for its lifetime (OS singleton guard).
 * - Uses randomized per-instance pipe/socket path (blocks squatting).
 * - Mutual HMAC-SHA256 challenge-response (token never crosses the pipe).
 * - Pre-auth 2 s timeout, 4 KiB frame cap, max connections cap.
 * - Connection-bound `{ client, projectDirs }` — per-call client overrides ignored.
 * - Serializes mutating tool calls in an in-memory FIFO queue (0 contention).
 */
export async function startDaemonServer(
  options: DaemonServerOptions,
): Promise<RunningDaemon> {
  const realStore = await fs.realpath(options.storePath);
  const token = crypto.randomBytes(32).toString("hex");
  const endpointStr = buildRandomEndpoint(realStore);
  const lockPath = path.join(realStore, OS_LOCK_DIR_NAME, DAEMON_LOCK_DB_NAME);
  const singleton: SingletonLockHandle | null = await acquireSingletonLock(
    lockPath,
    0,
  );
  if (singleton === null) {
    throw new Error("DAEMON_ALREADY_RUNNING");
  }

  const endpoint: DaemonEndpoint = {
    endpoint: endpointStr,
    token,
    version: options.version,
    safetyRulesVersion: options.safetyRulesVersion,
    startedAt: new Date().toISOString(),
  };

  const maxConnections = options.maxConnections ?? MAX_DAEMON_CONNECTIONS;
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const initialIdleTimeoutMs = options.initialIdleTimeoutMs ?? idleTimeoutMs;
  const isMutating =
    options.isMutatingTool ?? ((name: string) => name === "save_memory");

  const sockets = new Set<net.Socket>();
  let seenConnection = false;
  let writeTail: Promise<void> = Promise.resolve();
  let inFlightCalls = 0;
  let idleTimer: NodeJS.Timeout | undefined;
  let closing = false;
  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });

  const enqueueWrite = <T>(work: () => Promise<T>): Promise<T> => {
    const run = writeTail.then(work, work);
    writeTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  const resetIdleTimer = () => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
    const activeIdleMs = seenConnection ? idleTimeoutMs : initialIdleTimeoutMs;
    if (activeIdleMs <= 0 || closing) return;
    if (sockets.size > 0 || inFlightCalls > 0) return;
    idleTimer = setTimeout(() => {
      idleTimer = undefined;
      if (sockets.size === 0 && inFlightCalls === 0 && !closing) {
        void close();
      }
    }, activeIdleMs);
    idleTimer.unref();
  };

  const server = net.createServer((socket) => {
    if (closing || sockets.size >= maxConnections) {
      socket.destroy();
      return;
    }
    seenConnection = true;
    sockets.add(socket);
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }

    let phase: "hello" | "auth" | "ready" = "hello";
    let expectedClientMac = "";
    let session: DaemonSessionInfo | null = null;

    const authTimer = setTimeout(() => {
      if (phase !== "ready") {
        socket.destroy();
      }
    }, PREAUTH_TIMEOUT_MS);
    authTimer.unref();

    let chunks: Buffer[] = [];
    let pendingBytes = 0;

    const handleFrame = (lineBuf: Buffer) => {
      const trimmed =
        lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0d
          ? lineBuf.subarray(0, lineBuf.length - 1)
          : lineBuf;
      if (trimmed.length === 0) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed.toString("utf8"));
      } catch {
        socket.destroy();
        return;
      }
      if (!isPlainObject(parsed)) {
        socket.destroy();
        return;
      }

      if (phase === "hello") {
        const msg = parsed as unknown as ClientHelloMessage;
        if (
          msg.type !== "hello" ||
          !isValidNonce(msg.clientNonce) ||
          msg.version !== options.version ||
          msg.safetyRulesVersion !== options.safetyRulesVersion ||
          !isValidDaemonClientId(msg.client) ||
          !Array.isArray(msg.projectDirs) ||
          msg.projectDirs.length > 16 ||
          msg.projectDirs.some((d) => typeof d !== "string" || d.length > 1024)
        ) {
          socket.destroy();
          return;
        }
        const serverNonce = crypto.randomBytes(24).toString("hex");
        const serverMac = computeServerMac(
          token,
          msg.clientNonce,
          serverNonce,
          options.version,
          options.safetyRulesVersion,
        );
        expectedClientMac = computeClientMac(
          token,
          serverNonce,
          msg.clientNonce,
          msg.client,
          msg.projectDirs,
        );
        session = {
          client: msg.client,
          projectDirs: [...msg.projectDirs],
        };
        phase = "auth";
        sendJsonLine(socket, { type: "challenge", serverNonce, serverMac });
        return;
      }

      if (phase === "auth") {
        const msg = parsed as unknown as ClientAuthMessage;
        if (
          msg.type !== "auth" ||
          typeof msg.clientMac !== "string" ||
          !timingSafeHexEqual(msg.clientMac, expectedClientMac)
        ) {
          socket.destroy();
          return;
        }
        clearTimeout(authTimer);
        phase = "ready";
        sendJsonLine(socket, { type: "ready" });
        return;
      }

      // Authenticated RPC phase.
      const req = parsed as unknown as DaemonRpcRequest;
      if (
        (typeof req.id !== "number" && typeof req.id !== "string") ||
        typeof req.method !== "string" ||
        session === null
      ) {
        socket.destroy();
        return;
      }
      const boundSession = session;
      const reply = (res: DaemonRpcResponse) => sendJsonLine(socket, res);

      if (req.method === "daemon.ping") {
        reply({ id: req.id, result: { ok: true } });
        return;
      }
      if (req.method === "daemon.status") {
        reply({
          id: req.id,
          result: {
            version: options.version,
            safetyRulesVersion: options.safetyRulesVersion,
            connections: sockets.size,
            inFlight: inFlightCalls,
            startedAt: endpoint.startedAt,
          },
        });
        return;
      }
      if (req.method === "daemon.shutdown") {
        reply({ id: req.id, result: { ok: true } });
        void close();
        return;
      }
      if (req.method === "tool.call") {
        const params = isPlainObject(req.params) ? req.params : undefined;
        if (!params || typeof params.name !== "string") {
          reply({
            id: req.id,
            error: { code: "INVALID_INPUT", message: "Missing tool name" },
          });
          return;
        }
        const toolName = params.name;
        // Pass arguments by reference so __proto__ survives to Ajv.
        const toolArgs = params.arguments;
        inFlightCalls += 1;
        const stderrLines: string[] = [];
        const emitStderr = (line: string) => {
          if (stderrLines.length < 32) stderrLines.push(line);
        };
        const execCall = () =>
          Promise.resolve(
            options.onToolCall(boundSession, toolName, toolArgs, emitStderr),
          );
        const promise = isMutating(toolName)
          ? enqueueWrite(execCall)
          : execCall();
        void promise
          .then(
            (result) =>
              reply(
                stderrLines.length > 0
                  ? { id: req.id, result, stderr: stderrLines }
                  : { id: req.id, result },
              ),
            (error) =>
              reply({
                id: req.id,
                ...(stderrLines.length > 0 ? { stderr: stderrLines } : {}),
                error: {
                  code: "INTERNAL",
                  message:
                    error instanceof Error ? error.message : "Internal error",
                },
              }),
          )
          .finally(() => {
            inFlightCalls -= 1;
            resetIdleTimer();
          });
        return;
      }

      reply({
        id: req.id,
        error: { code: "UNKNOWN_METHOD", message: `Unknown method: ${req.method}` },
      });
    };

    socket.on("data", (chunk: Buffer) => {
      const limit =
        phase === "ready" ? MAX_RPC_FRAME_BYTES : MAX_PREAUTH_FRAME_BYTES;
      let offset = 0;
      while (offset < chunk.length) {
        const nl = chunk.indexOf(0x0a, offset);
        if (nl === -1) {
          const rest = chunk.subarray(offset);
          if (pendingBytes + rest.length > limit) {
            socket.destroy();
            return;
          }
          chunks.push(rest);
          pendingBytes += rest.length;
          return;
        }
        const slice = chunk.subarray(offset, nl);
        offset = nl + 1;
        if (pendingBytes + slice.length > limit) {
          socket.destroy();
          return;
        }
        const line =
          chunks.length === 0
            ? slice
            : Buffer.concat([...chunks, slice], pendingBytes + slice.length);
        chunks = [];
        pendingBytes = 0;
        handleFrame(line);
        if (socket.destroyed) return;
      }
    });

    const onDisconnect = () => {
      clearTimeout(authTimer);
      sockets.delete(socket);
      resetIdleTimer();
    };
    socket.once("close", onDisconnect);
    socket.on("error", onDisconnect);
  });

  let bound = false;
  let endpointPublished = false;
  let closePromise: Promise<void> | undefined;
  const close = (): Promise<void> => {
    if (closePromise) return closePromise;
    closing = true;
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
    closePromise = (async () => {
      for (const s of sockets) {
        s.destroy();
      }
      sockets.clear();
      if (bound) {
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
        });
        if (process.platform !== "win32") {
          await fs.unlink(endpointStr).catch(() => {});
        }
      }
      await writeTail;
      try {
        await options.onBeforeCleanup?.();
      } catch {
        // Always release endpoint and singleton lock even if context close throws.
      }
      if (endpointPublished) {
        await fs.unlink(endpointFilePath(realStore)).catch(() => {});
      }
      singleton.release();
      resolveClosed();
    })();
    return closePromise;
  };

  try {
    if (process.platform !== "win32") {
      await prepareUnixSocketDir(realStore, endpointStr);
    }
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(endpointStr, () => {
        bound = true;
        server.off("error", reject);
        resolve();
      });
    });
    if (process.platform !== "win32") {
      await fs.chmod(endpointStr, 0o600).catch(() => {});
    }
    await writeHardenedEndpoint(realStore, endpoint);
    endpointPublished = true;
    resetIdleTimer();
  } catch (error) {
    await close();
    throw error;
  }

  return {
    endpoint,
    closed,
    activeConnections: () => sockets.size,
    close,
  };
}
