import { Ajv } from "ajv";
import { execFile, spawn } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { GITIGNORE_CONTENT } from "../../src/cli/init.js";
import { runStoreDaemon } from "../../src/daemon/host.js";
import {
  connectToDaemon,
  endpointFilePath,
  readHardenedEndpoint,
} from "../../src/daemon/index.js";
import { journalDbPath, openGitJournal } from "../../src/git/journal.js";
import {
  INDEX_SCHEMA_VERSION,
  indexFilePath,
  rebuildIndex,
} from "../../src/index/index.js";
import { resolveIndexSafety } from "../../src/index/safety.js";
import { PACKAGE_SAFETY_CONFIG } from "../../src/safety/config.js";
import { tryParseCanonicalPermissionsFast } from "../../src/permissions/fast-parse.js";
import { parsePermissions } from "../../src/permissions/parse.js";
import { tryParseCanonicalMemoryFast } from "../../src/store/fast-format.js";
import {
  generateId,
  memoryFilePath,
  parseMemory,
  writeMemoryFile,
} from "../../src/store/index.js";
import { TOOL_INPUT_SCHEMAS } from "../../src/tools/definitions.js";
import { validateToolInput } from "../../src/tools/schemas.js";
import { packageVersion } from "../../src/version.js";
import { writeSyntheticPermissions } from "../tools/helpers.js";
import { Child, withDeadline } from "../tools/wire.js";

const runExec = promisify(execFile);
const root = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(import.meta.url);
let out: string | undefined;
let distMain: string;
const VERSION = packageVersion();
const { safetyRulesVersion: RULES } = resolveIndexSafety(PACKAGE_SAFETY_CONFIG);
const COLD_START_BUDGET_MS = 500;
const RECOVERY_BUDGET_MS = 1_000;

interface RpcResponse {
  id?: number;
  result?: unknown;
  error?: { code: number; message: string };
}

interface ToolResult {
  isError?: true;
  content: { type: string; text: string }[];
  structuredContent: Record<string, unknown> & {
    error?: { code: string };
    results?: { id: string; writer: string; content: string }[];
  };
}

/** Minimal newline-delimited JSON-RPC client for `node dist/cli/main.js serve`. */
class DistServe extends Child {
  private nextId = 0;
  private readonly pending = new Map<number, (r: RpcResponse) => void>();

  constructor(store: string, client: string, extraEnv: Record<string, string> = {}) {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      MEMOIR_HOME: store,
      MEMOIR_CLIENT: client,
      ...extraEnv,
    };
    if (!("MEMOIR_NO_DAEMON" in extraEnv)) delete env.MEMOIR_NO_DAEMON;
    delete env.MEMOIR_DAEMON_IDLE_MS;
    const child = spawn(process.execPath, [distMain, "serve"], {
      env,
      windowsHide: true,
    });
    super(child);
    children.add(this);
    child.stdin.on("error", () => {});
    createInterface({ input: child.stdout }).on("line", (line) => {
      const msg = JSON.parse(line) as RpcResponse;
      if (typeof msg.id === "number") this.pending.get(msg.id)?.(msg);
    });
  }

  async request(method: string, params?: object): Promise<RpcResponse> {
    const id = ++this.nextId;
    const reply = new Promise<RpcResponse>((resolve) => this.pending.set(id, resolve));
    this.process.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n",
    );
    try {
      return await withDeadline(
        Promise.race([
          reply,
          this.closed.then(({ code, signal }) => {
            throw new Error(`serve exited (${code ?? signal}). ${this.stderr}`);
          }),
        ]),
      );
    } finally {
      this.pending.delete(id);
    }
  }

  async initialize(): Promise<this> {
    const res = await this.request("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "memoir-s3-test", version: "1" },
    });
    expect((res.result as { serverInfo: { name: string } }).serverInfo.name).toBe("memoir");
    this.process.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    return this;
  }

  async call(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    const res = await this.request("tools/call", { name, arguments: args });
    expect(res.error, JSON.stringify(res.error)).toBeUndefined();
    return res.result as ToolResult;
  }

  override async close() {
    const status = await super.close();
    children.delete(this);
    return status;
  }
}

const children = new Set<DistServe>();
const tempDirs: string[] = [];

function ok(result: ToolResult): ToolResult["structuredContent"] {
  expect(result.isError, JSON.stringify(result.structuredContent)).toBeUndefined();
  return result.structuredContent;
}

async function makeStore(withGit: boolean): Promise<string> {
  const store = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "memoir-s3-")),
  );
  tempDirs.push(store);
  await writeSyntheticPermissions(store, {
    clients: {
      "alpha-client": { read: true, write: true, projects: ["*"] },
      "beta-client": { read: true, write: true, projects: ["*"] },
      "gamma-client": { read: true, write: false, projects: ["project-a"] },
    },
  });
  await fs.writeFile(path.join(store, ".gitignore"), GITIGNORE_CONTENT, "utf8");
  await fs.mkdir(path.join(store, "projects"), { recursive: true });
  if (withGit) {
    const git = (args: string[]) =>
      runExec("git", ["-C", store, ...args], { windowsHide: true, timeout: 15_000 });
    await git(["init", "-q", "-b", "main"]);
    await git(["config", "user.name", "Test User"]);
    await git(["config", "user.email", "test@example.invalid"]);
    await git(["config", "core.autocrlf", "false"]);
    await git(["add", "--", ".gitignore", "permissions.yaml"]);
    await git(["commit", "-q", "-m", "init store"]);
  }
  return store;
}

async function seedAndIndex(store: string, count: number): Promise<void> {
  let clock = Date.UTC(2026, 11, 1);
  for (let i = 0; i < count; i += 1) {
    clock += 1_000;
    await writeMemoryFile(store, {
      id: generateId(clock),
      project: i % 2 === 0 ? "project-a" : "project-b",
      tags: ["seed"],
      writer: "alpha-client",
      created: new Date(clock).toISOString().replace(/\.\d{3}Z$/, "Z"),
      status: "active",
      body: `Seeded note ${i} about walrus migration batch ${i % 7}.`,
    });
  }
  await rebuildIndex(store, { logger: () => {} });
}

const exists = (p: string) => fsSync.existsSync(p);

async function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs: number): Promise<number> {
  const start = performance.now();
  while (!(await cond())) {
    if (performance.now() - start > timeoutMs) {
      throw new Error(`condition not met within ${timeoutMs} ms`);
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  return performance.now() - start;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Lists PIDs of `__daemon --store <store>` processes (no PID is published in endpoint.json). */
async function daemonPids(store: string): Promise<number[]> {
  const { stdout } =
    process.platform === "win32"
      ? await runExec(
          "powershell.exe",
          [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | ForEach-Object { \"$($_.ProcessId)`t$($_.CommandLine)\" }",
          ],
          { windowsHide: true, timeout: 20_000 },
        )
      : await runExec("ps", ["-eo", "pid=,args="]);
  const needle = store.toLowerCase();
  return stdout
    .split(/\r?\n/)
    .filter((l) => l.includes("__daemon") && l.toLowerCase().includes(needle))
    .map((l) => Number.parseInt(l.trim(), 10))
    .filter((n) => Number.isInteger(n) && n > 0 && n !== process.pid);
}

async function probe(store: string, client = "probe-client") {
  return connectToDaemon({
    storePath: store,
    version: VERSION,
    safetyRulesVersion: RULES,
    client,
  });
}

/** Asks any live daemon to shut down, then waits for its endpoint to go away. */
async function stopDaemon(store: string): Promise<void> {
  const endpoint = endpointFilePath(store);
  if (!exists(endpoint)) return;
  const c = await probe(store).catch(() => null);
  if (c) {
    await c.shutdown().catch(() => {});
    c.close();
  }
  await waitFor(() => !exists(endpoint), 7_000).catch(() => {});
}

beforeAll(async () => {
  const dist = path.join(root, "dist");
  await fs.mkdir(dist, { recursive: true });
  out = await fs.mkdtemp(path.join(dist, "s3-wiring-"));
  const buildDir = path.join(out, "dist");
  await runExec(
    process.execPath,
    [
      require.resolve("typescript/bin/tsc"),
      "-p",
      "tsconfig.build.json",
      "--outDir",
      buildDir,
    ],
    { cwd: root, timeout: 60_000, windowsHide: true },
  );
  await fs.copyFile(
    path.join(root, "package.json"),
    path.join(out, "package.json"),
  );
  distMain = path.join(buildDir, "cli", "main.js");
}, 65_000);

afterAll(async () => {
  if (out !== undefined) {
    await fs.rm(out, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  }
});

afterEach(async () => {
  for (const child of children) {
    child.process.kill();
    await withDeadline(child.closed, 10_000).catch(() => {});
  }
  children.clear();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await stopDaemon(dir);
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

describe("Draft S3: fast zero-SDK stdio start and shared per-store daemon wiring", () => {
  it.each(["direct stdio", "daemon"])(
    "rebuilds a large version-5 index before the first %s read",
    async (mode) => {
      const store = await makeStore(false);
      await seedAndIndex(store, 2);
      const indexPath = indexFilePath(store);
      const old = new DatabaseSync(indexPath);
      try {
        old.exec(`
        UPDATE meta SET value = '5' WHERE key = 'schema_version';
        CREATE TABLE padding (bytes BLOB);
        INSERT INTO padding VALUES (zeroblob(600000));
      `);
      } finally {
        old.close();
      }
      expect((await fs.stat(indexPath)).size).toBeGreaterThan(512 * 1024);

      const args = { query: "walrus migration", project: "project-a" };
      if (mode === "direct stdio") {
        const shim = await new DistServe(store, "alpha-client", {
          MEMOIR_NO_DAEMON: "1",
          MEMOIR_BG_VERIFY_DELAY_MS: "0",
        }).initialize();
        expect(ok(await shim.call("search_memory", args)).results).toHaveLength(
          1,
        );
        await shim.close();
      } else {
        const running = runStoreDaemon(store);
        try {
          await waitFor(() => exists(endpointFilePath(store)), 4_000);
          const client = await probe(store, "alpha-client");
          expect(client).not.toBeNull();
          try {
            const replies = await Promise.all([
              client!.callTool("search_memory", args),
              client!.callTool("search_memory", args),
            ]);
            for (const reply of replies)
              expect(ok(reply as ToolResult).results).toHaveLength(1);
          } finally {
            client?.close();
          }
        } finally {
          await stopDaemon(store);
          await running;
        }
      }

      const upgraded = new DatabaseSync(indexPath, { readOnly: true });
      try {
        expect(
          upgraded
            .prepare("SELECT value FROM meta WHERE key = 'schema_version'")
            .get()?.value,
        ).toBe(String(INDEX_SCHEMA_VERSION));
      } finally {
        upgraded.close();
      }
    },
    15_000,
  );

  it.each(["async reconcile", "worker rebuild"])(
    "matches pending journal bytes during %s",
    async (mode) => {
      const store = await makeStore(true);
      const useWorker = mode === "worker rebuild";
      await seedAndIndex(store, useWorker ? 200 : 0);
      if (useWorker) {
        const git = (args: string[]) =>
          runExec("git", ["-C", store, ...args], { windowsHide: true });
        await git(["add", "--", "projects"]);
        await git(["commit", "-m", "Seed notes"]);
        await fs.unlink(indexFilePath(store));
      }
      // This marker keeps both journal entries pending while the index scans.
      await fs.writeFile(path.join(store, ".git", "BISECT_LOG"), "");
      const journal = openGitJournal(store);
      const original = generateId();
      const edited = generateId();
      try {
        for (const id of [original, edited]) {
          const project = "project-a";
          const writer = "alpha-client";
          await writeMemoryFile(store, {
            id,
            project,
            writer,
            tags: ["seed"],
            status: "active",
            created: "2026-12-08T00:00:00Z",
            body: "Journaled puffin count.",
          });
          const fullPath = memoryFilePath(store, project, id);
          journal.enqueueSave({
            id,
            project,
            writer,
            status: "active",
            relPath: `projects/${project}/${id}.md`,
            fileBytes: await fs.readFile(fullPath),
          });
          if (id === edited)
            await fs.appendFile(fullPath, "\nExternally edited count.\n");
        }
      } finally {
        journal.close();
      }

      const shim = await new DistServe(store, "alpha-client", {
        MEMOIR_NO_DAEMON: "1",
        MEMOIR_BG_VERIFY_DELAY_MS: "0",
        MEMOIR_SCAN_WORKERS: useWorker ? "1" : "0",
      }).initialize();
      const found = ok(
        await shim.call("search_memory", {
          query: "puffin",
          project: "project-a",
        }),
      );
      expect(found.results).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: original, writer: "alpha-client" }),
          expect.objectContaining({ id: edited, writer: "external" }),
        ]),
      );
      await shim.close();
      const pending = new DatabaseSync(journalDbPath(store), {
        readOnly: true,
      });
      try {
        expect(
          pending
            .prepare("SELECT state FROM journal_entries ORDER BY seq")
            .all()
            .map((row) => row.state),
        ).toEqual(["pending", "pending"]);
      } finally {
        pending.close();
      }
    },
    30_000,
  );

  it("answers initialize + search_memory on a warm 200-note store within the cold-start budget", async () => {
    const store = await makeStore(false);
    await seedAndIndex(store, 200);

    const run = async () => {
      const t0 = performance.now();
      const shim = new DistServe(store, "alpha-client");
      await shim.initialize();
      const found = ok(
        await shim.call("search_memory", { query: "walrus migration", project: "project-a", limit: 5 }),
      );
      const ms = performance.now() - t0;
      expect(found.results?.length).toBe(5);
      expect(await shim.close()).toEqual({ code: 0, signal: null });
      return ms;
    };

    const warmupMs = await run(); // fills the V8 compile cache and the OS file cache
    const measuredMs = await run();
    console.log(
      `[s3] cold start initialize+search_memory: warmup=${warmupMs.toFixed(1)} ms measured=${measuredMs.toFixed(1)} ms (budget ${COLD_START_BUDGET_MS} ms)`,
    );
    expect(measuredMs).toBeLessThan(COLD_START_BUDGET_MS);
  });

  it("shares one daemon across 3 serve processes, binds client identity per connection, and auto-exits when they close", async () => {
    const store = await makeStore(true);
    await seedAndIndex(store, 4);
    const endpoint = endpointFilePath(store);

    const alpha = await new DistServe(store, "alpha-client").initialize();
    const beta = await new DistServe(store, "beta-client").initialize();
    const gamma = await new DistServe(store, "gamma-client").initialize();
    const shims = [alpha, beta, gamma];

    // All three shims connect to the same daemon: 3 shims + this probe = 4 connections.
    await waitFor(() => exists(endpoint), 5_000);
    const published = await readHardenedEndpoint(store);
    expect(published?.version).toBe(VERSION);
    expect(published?.safetyRulesVersion).toBe(RULES);
    const token = published!.token;
    let daemonProbe = await probe(store);
    try {
      await waitFor(async () => {
        daemonProbe ??= await probe(store);
        return (
          daemonProbe !== null && (await daemonProbe.status()).connections === 4
        );
      }, 5_000);
    } finally {
      daemonProbe?.close();
    }
    expect(await daemonPids(store)).toHaveLength(1);

    // gamma shares the daemon with alpha but is still denied writes by its own identity.
    const denied = await gamma.call("save_memory", {
      content: "Gamma should never be able to write this note.",
      project: "project-a",
    });
    expect(denied.isError).toBe(true);
    expect(denied.structuredContent.error?.code).toBe("PERMISSION_DENIED");

    // Concurrent writes from alpha and beta all land with no lock timeouts.
    const saves = await Promise.all(
      Array.from({ length: 10 }, (_, i) => {
        const shim = i % 2 === 0 ? alpha : beta;
        return shim.call("save_memory", {
          content: `Concurrent zebrafish note number ${i} from the shared daemon test.`,
          project: "project-a",
          tags: ["s3"],
        });
      }),
    );
    const saved = saves.map(ok);
    expect(saved.every((s) => s.searchable === true)).toBe(true);

    for (const shim of shims) {
      const found = ok(
        await shim.call("search_memory", { query: "zebrafish", project: "project-a", limit: 20 }),
      );
      expect(found.results).toHaveLength(10);
      const writers = new Map(found.results!.map((r) => [r.id, r.writer]));
      saved.forEach((s, i) => {
        expect(writers.get(s.id as string)).toBe(i % 2 === 0 ? "alpha-client" : "beta-client");
      });
    }
    expect((await readHardenedEndpoint(store))?.token).toBe(token);
    const [daemonPid] = await daemonPids(store);

    for (const shim of shims) {
      expect(await shim.close()).toEqual({ code: 0, signal: null });
      expect(shim.stderr).not.toContain("LOCK_TIMEOUT");
    }
    const exitMs = await waitFor(() => !exists(endpoint), 3_000);
    console.log(`[s3] daemon removed endpoint.json ${exitMs.toFixed(1)} ms after last shim closed`);
    expect(exitMs).toBeLessThan(1_500);
    await waitFor(() => !pidAlive(daemonPid!), 3_000);

    // No lingering handles: a single rm with no retries must succeed (no EBUSY on Windows).
    await fs.rm(store, { recursive: true, force: true });
    expect(exists(store)).toBe(false);
  }, 30_000);

  it("MEMOIR_NO_DAEMON=1 serves initialize, save_memory and search_memory without a daemon", async () => {
    const store = await makeStore(true);
    await seedAndIndex(store, 4);
    const shim = await new DistServe(store, "alpha-client", { MEMOIR_NO_DAEMON: "1" }).initialize();
    const saved = ok(
      await shim.call("save_memory", { content: "Escape hatch note about narwhals.", project: "project-a" }),
    );
    const found = ok(await shim.call("search_memory", { query: "narwhals", project: "project-a", limit: 5 }));
    expect(found.results?.map((r) => r.id)).toEqual([saved.id]);
    expect(found.results?.[0]?.writer).toBe("alpha-client");
    expect(await shim.close()).toEqual({ code: 0, signal: null });
    expect(exists(endpointFilePath(store))).toBe(false);
    expect(exists(path.join(store, ".daemon"))).toBe(false);
  });

  it("replays an unknown MCP method into the SDK one way and keeps serving tools/call", async () => {
    const store = await makeStore(false);
    await seedAndIndex(store, 4);
    const shim = await new DistServe(store, "alpha-client").initialize();
    const unknown = await shim.request("resources/list", {});
    // The SDK answers (result or JSON-RPC error); either way the process stays up.
    expect(unknown.result !== undefined || unknown.error !== undefined).toBe(true);
    const tools = await shim.request("tools/list");
    expect((tools.result as { tools: unknown[] }).tools.length).toBeGreaterThan(0);
    const found = ok(await shim.call("search_memory", { query: "walrus", project: "project-a", limit: 2 }));
    expect(found.results).toHaveLength(2);
    expect(await shim.close()).toEqual({ code: 0, signal: null });
  });

  it("recovers within budget after the daemon process is killed", async () => {
    const store = await makeStore(true);
    await seedAndIndex(store, 4);
    const endpoint = endpointFilePath(store);

    const bgEnv = { MEMOIR_BACKGROUND_GIT: "1" };
    const shimA = await new DistServe(store, "alpha-client", bgEnv).initialize();
    ok(await shimA.call("save_memory", { content: "Before the daemon crash: felid ocelot.", project: "project-a" }));
    await waitFor(() => exists(endpoint), 5_000);
    const oldToken = (await readHardenedEndpoint(store))?.token;
    const pids = await daemonPids(store);
    expect(pids).toHaveLength(1);

    process.kill(pids[0]!, "SIGKILL");
    await waitFor(() => !pidAlive(pids[0]!), 5_000);
    expect(exists(endpoint)).toBe(true); // hard kill leaves a stale endpoint behind

    let t0 = performance.now();
    ok(await shimA.call("save_memory", { content: "After the daemon crash: felid lynx.", project: "project-a" }));
    const sameSessionMs = performance.now() - t0;

    const spawnT0 = performance.now();
    const shimB = await new DistServe(store, "beta-client", bgEnv).initialize();
    t0 = performance.now();
    ok(await shimB.call("save_memory", { content: "Fresh shim after crash: felid caracal.", project: "project-a" }));
    const freshShimMs = performance.now() - t0;
    console.log(
      `[s3] post-kill save_memory: same session=${sameSessionMs.toFixed(1)} ms, fresh shim save=${freshShimMs.toFixed(1)} ms (spawn+initialize+save=${(performance.now() - spawnT0).toFixed(1)} ms)`,
    );
    expect(sameSessionMs).toBeLessThan(RECOVERY_BUDGET_MS);
    expect(freshShimMs).toBeLessThan(RECOVERY_BUDGET_MS);

    // A replacement daemon publishes a fresh endpoint.
    await waitFor(async () => {
      const ep = await readHardenedEndpoint(store).catch(() => null);
      return ep !== null && ep.token !== oldToken;
    }, 5_000);

    const found = ok(
      await shimB.call("search_memory", { query: "felid", project: "project-a", limit: 10 }),
    );
    expect(found.results).toHaveLength(3);
    expect(await shimA.close()).toEqual({ code: 0, signal: null });
    expect(await shimB.close()).toEqual({ code: 0, signal: null });
  }, 30_000);

  it("keeps canonical fast-parsers and zero-Ajv validators in exact parity with yaml and Ajv", () => {
    const cleanPerms = [
      "version: 1",
      "defaults:",
      "  read: false",
      "  write: false",
      "  projects: []",
      "clients:",
      "  claude-code:",
      "    read: true",
      "    write: true",
      '    projects: ["*"]',
      "  cursor:",
      "    read: true",
      "    write: false",
      "    projects:",
      "      - alpha",
      "      - beta",
      "",
    ].join("\n");
    expect(tryParseCanonicalPermissionsFast(cleanPerms)).toEqual(
      parsePermissions(cleanPerms),
    );
    // Any non-canonical or malformed YAML must fall back (return null).
    expect(
      tryParseCanonicalPermissionsFast("version: 1\nclients: { a: {} }\n"),
    ).toBeNull();
    expect(
      tryParseCanonicalPermissionsFast(
        "version: 1\ndefaults:\n  read: true\n  read: false\n",
      ),
    ).toBeNull();
    // Missing whitespace after ':' (e.g. `read:true`) is invalid YAML mapping syntax and must fall back.
    expect(
      tryParseCanonicalPermissionsFast(
        cleanPerms.replace("read: true", "read:true"),
      ),
    ).toBeNull();

    const id = generateId();
    const cleanNote = `---\nid: ${id}\nproject: alpha\ntags: [perf, s3]\nwriter: claude-code\ncreated: 2026-12-08T00:00:00Z\nstatus: active\n---\nFast frontmatter note.\n`;
    expect(
      tryParseCanonicalMemoryFast(cleanNote, { preserveBodyLineEndings: true }),
    ).toEqual(parseMemory(cleanNote, { preserveBodyLineEndings: true }));
    expect(
      tryParseCanonicalMemoryFast(`---\nid: "${id}" # comment\n---\nhi\n`),
    ).toBeNull();
    // YAML boolean/null plain scalars (e.g. `confirmed_by: true`) must fall back to full yaml parser.
    const boolConfirmed = `---\nid: ${id}\nproject: alpha\ntags: [instruction]\nwriter: claude-code\ncreated: 2026-12-08T00:00:00Z\nstatus: active\nconfirmed_by: true\nconfirmed_at: 2026-12-08T00:00:00Z\n---\nSuggested rule.\n`;
    expect(tryParseCanonicalMemoryFast(boolConfirmed)).toBeNull();
    const parsedBoolConfirmed = parseMemory(boolConfirmed);
    expect(parsedBoolConfirmed.ok).toBe(true);
    if (parsedBoolConfirmed.ok) {
      expect(parsedBoolConfirmed.memory.confirmed_by).toBeUndefined();
    }

    // Zero-Ajv tool input validators match Ajv on valid, invalid, and __proto__ cases.
    const ajv = new Ajv({ strict: true, coerceTypes: false, ownProperties: true });
    const searchAjv = ajv.compile(TOOL_INPUT_SCHEMAS.search_memory);
    const saveAjv = ajv.compile(TOOL_INPUT_SCHEMAS.save_memory);
    const listAjv = ajv.compile(TOOL_INPUT_SCHEMAS.list_memories);

    const searchCases: unknown[] = [
      { query: "maple" },
      { query: "maple", limit: 10, project: "alpha", tags: ["s3"] },
      { query: "🚀".repeat(500) },
      { query: "🚀".repeat(501) },
      { query: "" },
      { query: "maple", limit: "10" },
      { query: "maple", limit: 51 },
      { query: "maple", extra: true },
      JSON.parse('{"query":"maple","__proto__":{}}'),
    ];
    for (const input of searchCases) {
      let fastOk = true;
      try {
        validateToolInput("search_memory", input);
      } catch {
        fastOk = false;
      }
      expect(fastOk).toBe(Boolean(searchAjv(input)));
    }

    const saveCases: unknown[] = [
      { content: "hello", project: "alpha", tags: ["a", "b"] },
      { content: "hello", tags: ["dup", "dup"] },
      { content: "" },
      { content: "hello", writer: "spoof" },
    ];
    for (const input of saveCases) {
      let fastOk = true;
      try {
        validateToolInput("save_memory", input);
      } catch {
        fastOk = false;
      }
      expect(fastOk).toBe(Boolean(saveAjv(input)));
    }

    expect(() =>
      validateToolInput("list_memories", JSON.parse('{"__proto__":{}}')),
    ).toThrow();
    expect(listAjv(JSON.parse('{"__proto__":{}}'))).toBe(false);
  });
});
