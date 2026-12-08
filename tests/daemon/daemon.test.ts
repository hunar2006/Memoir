import crypto from "node:crypto";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildRandomEndpoint,
  connectToDaemon,
  endpointFilePath,
  isValidEndpointForStore,
  readHardenedEndpoint,
  startDaemonServer,
  writeHardenedEndpoint,
  type DaemonClient,
  type RunningDaemon,
} from "../../src/daemon/index.js";
import { closeAllOsWriteLocks } from "../../src/store/os-lock.js";

const VERSION = "0.2.3";
const RULES_HASH = "a".repeat(64);

let store: string;
let daemon: RunningDaemon | undefined;
const clients: DaemonClient[] = [];

beforeEach(async () => {
  store = await fs.mkdtemp(path.join(os.tmpdir(), "memoir-daemon-"));
});

afterEach(async () => {
  for (const c of clients) c.close();
  clients.length = 0;
  if (daemon) {
    await daemon.close();
    daemon = undefined;
  }
  closeAllOsWriteLocks();
  await fs.rm(store, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 50,
  });
});

describe("Shared per-store daemon with mutual HMAC auth (D-91)", () => {
  it.skipIf(process.platform === "win32")(
    "listens in a private temp directory for long Unix socket paths",
    async () => {
      const longStore = await fs.realpath(store);
      const nested = path.join(longStore, "long".repeat(30));
      await fs.mkdir(nested);
      const fallbackDir = path.dirname(buildRandomEndpoint(nested));
      try {
        daemon = await startDaemonServer({
          storePath: nested,
          version: VERSION,
          safetyRulesVersion: RULES_HASH,
          idleTimeoutMs: 0,
          onToolCall: () => ({}),
        });
        expect(path.dirname(daemon.endpoint.endpoint)).toBe(fallbackDir);
        const stat = await fs.lstat(fallbackDir);
        expect(stat.uid).toBe(process.getuid?.());
        expect(stat.mode & 0o7777).toBe(0o700);
        const client = await connectToDaemon({
          storePath: nested,
          version: VERSION,
          safetyRulesVersion: RULES_HASH,
          client: "cursor",
        });
        expect(client).not.toBeNull();
        try {
          await client?.ping();
        } finally {
          client?.close();
        }
      } finally {
        await daemon?.close();
        await fs.rmdir(fallbackDir).catch(() => {});
      }
    },
  );

  it("closes the listener when endpoint publication fails and releases the singleton", async () => {
    const target = endpointFilePath(store);
    await fs.mkdir(target, { recursive: true });
    const listen = vi.spyOn(net.Server.prototype, "listen");
    const options = {
      storePath: store,
      version: VERSION,
      safetyRulesVersion: RULES_HASH,
      idleTimeoutMs: 0,
      onToolCall: () => ({}),
    };
    try {
      await expect(startDaemonServer(options)).rejects.toThrow();
      expect(listen).toHaveBeenCalledTimes(1);
      expect(
        (listen.mock.instances[0] as net.Server | undefined)?.listening,
      ).toBe(false);
      if (process.platform !== "win32") {
        const socketPath = listen.mock.calls[0]?.[0];
        expect(typeof socketPath).toBe("string");
        await expect(fs.lstat(socketPath as string)).rejects.toMatchObject({
          code: "ENOENT",
        });
      }
    } finally {
      const server = listen.mock.instances[0] as net.Server | undefined;
      if (server?.listening) server.close();
      listen.mockRestore();
    }
    await fs.rmdir(target);
    daemon = await startDaemonServer(options);
  });

  it("authenticates 3 concurrent clients, binds client identity, and serializes mutating calls FIFO", async () => {
    const order: string[] = [];
    let activeWrites = 0;
    let maxConcurrentWrites = 0;

    daemon = await startDaemonServer({
      storePath: store,
      version: VERSION,
      safetyRulesVersion: RULES_HASH,
      idleTimeoutMs: 0,
      onToolCall: async (session, name, args) => {
        if (name === "save_memory") {
          activeWrites += 1;
          maxConcurrentWrites = Math.max(maxConcurrentWrites, activeWrites);
          await new Promise((r) => setTimeout(r, 15));
          order.push(
            `${session.client}:${String((args as { seq?: number })?.seq)}`,
          );
          activeWrites -= 1;
          return { ok: true, writer: session.client };
        }
        return {
          client: session.client,
          dirs: session.projectDirs,
          hasProto:
            typeof args === "object" &&
            args !== null &&
            Object.hasOwn(args, "__proto__"),
        };
      },
    });

    const ids = ["claude-code", "cursor", "codex"] as const;
    for (const id of ids) {
      const c = await connectToDaemon({
        storePath: store,
        version: VERSION,
        safetyRulesVersion: RULES_HASH,
        client: id,
        projectDirs: [path.join(store, id)],
      });
      expect(c).not.toBeNull();
      clients.push(c!);
    }

    // Verify bound identity + status + ping.
    await clients[0]!.ping();
    const status = await clients[0]!.status();
    expect(status.connections).toBe(3);

    const readResults = await Promise.all(
      clients.map((c, i) =>
        c.callTool("list_memories", { spoofClient: `evil-${i}` }),
      ),
    );
    expect(readResults.map((r) => (r as { client: string }).client)).toEqual([
      "claude-code",
      "cursor",
      "codex",
    ]);

    // Verify concurrent mutating calls serialize cleanly with maxConcurrentWrites = 1.
    const writeResults = await Promise.all([
      clients[0]!.callTool("save_memory", { seq: 1 }),
      clients[1]!.callTool("save_memory", { seq: 2 }),
      clients[2]!.callTool("save_memory", { seq: 3 }),
      clients[0]!.callTool("save_memory", { seq: 4 }),
    ]);
    expect(maxConcurrentWrites).toBe(1);
    expect(order).toHaveLength(4);
    expect(writeResults.map((r) => (r as { writer: string }).writer)).toEqual([
      "claude-code",
      "cursor",
      "codex",
      "claude-code",
    ]);
  });

  it("enforces singleton lock so a second daemon cannot bind the same store", async () => {
    daemon = await startDaemonServer({
      storePath: store,
      version: VERSION,
      safetyRulesVersion: RULES_HASH,
      idleTimeoutMs: 0,
      onToolCall: () => ({}),
    });
    await expect(
      startDaemonServer({
        storePath: store,
        version: VERSION,
        safetyRulesVersion: RULES_HASH,
        idleTimeoutMs: 0,
        onToolCall: () => ({}),
      }),
    ).rejects.toThrow("DAEMON_ALREADY_RUNNING");
  });

  it("rejects mismatched version or safetyRulesVersion cleanly (returns null)", async () => {
    daemon = await startDaemonServer({
      storePath: store,
      version: VERSION,
      safetyRulesVersion: RULES_HASH,
      idleTimeoutMs: 0,
      onToolCall: () => ({}),
    });
    expect(
      await connectToDaemon({
        storePath: store,
        version: "0.2.4",
        safetyRulesVersion: RULES_HASH,
        client: "cursor",
      }),
    ).toBeNull();
    expect(
      await connectToDaemon({
        storePath: store,
        version: VERSION,
        safetyRulesVersion: "b".repeat(64),
        client: "cursor",
      }),
    ).toBeNull();
  });

  it("rejects forged UNC pipe endpoints before dialing (blocks NTLM credential leaks)", async () => {
    const realStore = await fs.realpath(store);
    expect(
      isValidEndpointForStore("\\\\evil-host\\pipe\\memoir-abc", realStore, "win32"),
    ).toBe(false);
    expect(
      isValidEndpointForStore(
        "\\\\.\\pipe\\memoir-0000000000000000-" + "a".repeat(32),
        realStore,
        "win32",
      ),
    ).toBe(false);

    const valid = buildRandomEndpoint(realStore, "win32");
    expect(isValidEndpointForStore(valid, realStore, "win32")).toBe(true);

    // Tampered endpoint.json on disk must be refused by readHardenedEndpoint.
    await writeHardenedEndpoint(realStore, {
      endpoint: "\\\\evil-host\\pipe\\memoir-steal",
      token: "c".repeat(64),
      version: VERSION,
      safetyRulesVersion: RULES_HASH,
      startedAt: new Date().toISOString(),
    });
    expect(await readHardenedEndpoint(store)).toBeNull();
  });

  it("aborts handshake when an impersonator server fails serverMac verification", async () => {
    const realStore = await fs.realpath(store);
    const fakeEndpoint = buildRandomEndpoint(realStore);
    if (process.platform !== "win32") {
      await fs.mkdir(path.dirname(fakeEndpoint), { recursive: true, mode: 0o700 });
    }
    let receivedAuthFrame = false;
    const rogue = net.createServer((socket) => {
      let sawHello = false;
      socket.on("data", (d) => {
        const text = d.toString("utf8");
        if (!sawHello && text.includes('"hello"')) {
          sawHello = true;
          // Impersonator does not know the real token, so sends a forged serverMac.
          socket.write(
            `${JSON.stringify({
              type: "challenge",
              serverNonce: crypto.randomBytes(24).toString("hex"),
              serverMac: "f".repeat(64),
            })}\n`,
          );
        } else if (text.includes('"auth"')) {
          receivedAuthFrame = true;
        }
      });
    });
    await new Promise<void>((resolve) => rogue.listen(fakeEndpoint, resolve));
    try {
      await writeHardenedEndpoint(realStore, {
        endpoint: fakeEndpoint,
        token: crypto.randomBytes(32).toString("hex"),
        version: VERSION,
        safetyRulesVersion: RULES_HASH,
        startedAt: new Date().toISOString(),
      });
      const client = await connectToDaemon({
        storePath: store,
        version: VERSION,
        safetyRulesVersion: RULES_HASH,
        client: "claude-code",
        connectTimeoutMs: 1_000,
      });
      expect(client).toBeNull();
      // Client must abort BEFORE ever sending an auth proof to an impersonator!
      expect(receivedAuthFrame).toBe(false);
    } finally {
      await new Promise<void>((resolve) => rogue.close(() => resolve()));
    }
  });

  it("auto-shuts down after idle timeout and cleans up endpoint.json", async () => {
    const realStore = await fs.realpath(store);
    daemon = await startDaemonServer({
      storePath: store,
      version: VERSION,
      safetyRulesVersion: RULES_HASH,
      idleTimeoutMs: 80,
      onToolCall: () => ({}),
    });
    expect(await readHardenedEndpoint(store)).not.toBeNull();
    await daemon.closed;
    daemon = undefined;
    await expect(fs.stat(endpointFilePath(realStore))).rejects.toThrow();
  });
});
