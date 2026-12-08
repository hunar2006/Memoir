import crypto from "node:crypto";
import net from "node:net";
import {
  computeClientMac,
  computeServerMac,
  isValidNonce,
  MAX_RPC_FRAME_BYTES,
  PREAUTH_TIMEOUT_MS,
  readHardenedEndpoint,
  timingSafeHexEqual,
  type DaemonRpcRequest,
  type DaemonRpcResponse,
  type ServerChallengeMessage,
} from "./protocol.js";

export interface DaemonClientOptions {
  readonly storePath: string;
  readonly version: string;
  readonly safetyRulesVersion: string;
  readonly client: string;
  readonly projectDirs?: readonly string[];
  readonly connectTimeoutMs?: number;
}

export interface DaemonClient {
  callTool(name: string, args: unknown): Promise<unknown>;
  ping(): Promise<void>;
  status(): Promise<Record<string, unknown>>;
  shutdown(): Promise<void>;
  close(): void;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Connects to a running Memoir store daemon after strictly validating
 * `<store>/.daemon/endpoint.json` and completing mutual HMAC-SHA256
 * challenge-response (server proves token ownership before client responds).
 * Returns `null` if no compatible live daemon is reachable.
 */
export async function connectToDaemon(
  options: DaemonClientOptions,
): Promise<DaemonClient | null> {
  const endpoint = await readHardenedEndpoint(options.storePath);
  if (endpoint === null) return null;
  if (
    endpoint.version !== options.version ||
    endpoint.safetyRulesVersion !== options.safetyRulesVersion
  ) {
    return null;
  }

  const timeoutMs = options.connectTimeoutMs ?? PREAUTH_TIMEOUT_MS;
  const clientNonce = crypto.randomBytes(24).toString("hex");
  const projectDirs = options.projectDirs ? [...options.projectDirs] : [];

  return await new Promise<DaemonClient | null>((resolve) => {
    let settled = false;
    const failHandshake = (socket?: net.Socket) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket?.destroy();
      resolve(null);
    };

    const socket = net.createConnection(endpoint.endpoint);
    const timer = setTimeout(() => failHandshake(socket), timeoutMs);
    timer.unref();

    let phase: "challenge" | "ready" | "open" = "challenge";
    let nextId = 1;
    const pending = new Map<
      number,
      {
        resolve: (value: unknown) => void;
        reject: (error: Error) => void;
      }
    >();

    const rejectAllPending = (reason: string) => {
      for (const entry of pending.values()) {
        entry.reject(new Error(reason));
      }
      pending.clear();
    };

    const sendLine = (msg: unknown) => {
      if (!socket.destroyed && socket.writable) {
        socket.write(`${JSON.stringify(msg)}\n`);
      }
    };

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
        if (phase !== "open") failHandshake(socket);
        else socket.destroy();
        return;
      }
      if (!isPlainObject(parsed)) {
        if (phase !== "open") failHandshake(socket);
        else socket.destroy();
        return;
      }

      if (phase === "challenge") {
        const msg = parsed as unknown as ServerChallengeMessage;
        if (
          msg.type !== "challenge" ||
          !isValidNonce(msg.serverNonce) ||
          typeof msg.serverMac !== "string"
        ) {
          failHandshake(socket);
          return;
        }
        const expectedServerMac = computeServerMac(
          endpoint.token,
          clientNonce,
          msg.serverNonce,
          options.version,
          options.safetyRulesVersion,
        );
        // Verify server proves token ownership BEFORE sending client proof.
        if (!timingSafeHexEqual(msg.serverMac, expectedServerMac)) {
          failHandshake(socket);
          return;
        }
        const clientMac = computeClientMac(
          endpoint.token,
          msg.serverNonce,
          clientNonce,
          options.client,
        );
        phase = "ready";
        sendLine({ type: "auth", clientMac });
        return;
      }

      if (phase === "ready") {
        if (parsed.type !== "ready") {
          failHandshake(socket);
          return;
        }
        phase = "open";
        settled = true;
        clearTimeout(timer);

        const rpc = (
          method: DaemonRpcRequest["method"],
          params?: Record<string, unknown>,
        ): Promise<unknown> => {
          if (socket.destroyed || !socket.writable) {
            return Promise.reject(new Error("DAEMON_DISCONNECTED"));
          }
          const id = nextId++;
          return new Promise<unknown>((res, rej) => {
            pending.set(id, { resolve: res, reject: rej });
            sendLine(params !== undefined ? { id, method, params } : { id, method });
          });
        };

        resolve({
          callTool(name: string, args: unknown): Promise<unknown> {
            return rpc("tool.call", { name, arguments: args });
          },
          async ping(): Promise<void> {
            await rpc("daemon.ping");
          },
          async status(): Promise<Record<string, unknown>> {
            return (await rpc("daemon.status")) as Record<string, unknown>;
          },
          async shutdown(): Promise<void> {
            await rpc("daemon.shutdown");
          },
          close(): void {
            rejectAllPending("DAEMON_CLOSED");
            socket.destroy();
          },
        });
        return;
      }

      // Open RPC response frame.
      const res = parsed as unknown as DaemonRpcResponse;
      if (typeof res.id !== "number") return;
      const waiter = pending.get(res.id);
      if (!waiter) return;
      pending.delete(res.id);
      if (res.error) {
        waiter.reject(new Error(`${res.error.code}: ${res.error.message}`));
      } else {
        waiter.resolve(res.result);
      }
    };

    let chunks: Buffer[] = [];
    let pendingBytes = 0;
    socket.on("data", (chunk: Buffer) => {
      let offset = 0;
      while (offset < chunk.length) {
        const nl = chunk.indexOf(0x0a, offset);
        if (nl === -1) {
          const rest = chunk.subarray(offset);
          if (pendingBytes + rest.length > MAX_RPC_FRAME_BYTES) {
            socket.destroy();
            return;
          }
          chunks.push(rest);
          pendingBytes += rest.length;
          return;
        }
        const slice = chunk.subarray(offset, nl);
        offset = nl + 1;
        if (pendingBytes + slice.length > MAX_RPC_FRAME_BYTES) {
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

    socket.once("connect", () => {
      sendLine({
        type: "hello",
        clientNonce,
        version: options.version,
        safetyRulesVersion: options.safetyRulesVersion,
        client: options.client,
        projectDirs,
      });
    });

    socket.once("error", () => {
      if (phase !== "open") failHandshake(socket);
      else rejectAllPending("DAEMON_DISCONNECTED");
    });

    socket.once("close", () => {
      if (phase !== "open") failHandshake(socket);
      else rejectAllPending("DAEMON_DISCONNECTED");
    });
  });
}
