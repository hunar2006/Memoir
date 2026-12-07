import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const LOCK_FILE = ".write.lock";

function option(name, fallback) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : fallback;
}

const noteCount = Number(option("--notes", "10000"));
const savesPerProcess = Number(option("--saves", "20"));
const searchNotes = Number(option("--search-notes", "0"));
const outFile = option("--out", null);
const keep = process.argv.includes("--keep");
const longWords = process.argv.includes("--long-words");

if (!Number.isInteger(noteCount) || noteCount < 1)
  throw new Error("--notes must be a positive integer");
if (!Number.isInteger(savesPerProcess) || savesPerProcess < 1)
  throw new Error("--saves must be a positive integer");
if (!Number.isInteger(searchNotes) || searchNotes < 0)
  throw new Error("--search-notes must be a non-negative integer");

const cli = path.resolve("dist/cli/main.js");
try {
  await fs.stat(cli);
} catch {
  throw new Error("dist/cli/main.js is missing. Run pnpm build first.");
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const ms = (start) => Math.round((performance.now() - start) * 10) / 10;

function encodeTime(timestamp) {
  let remaining = timestamp;
  const chars = new Array(10);
  for (let index = 9; index >= 0; index -= 1) {
    chars[index] = ALPHABET[remaining % 32];
    remaining = Math.floor(remaining / 32);
  }
  return chars.join("");
}

function encodeRandom80(bytes) {
  const chars = new Array(16);
  for (let block = 0; block < 2; block += 1) {
    const offset = block * 5;
    const out = block * 8;
    const b0 = bytes[offset];
    const b1 = bytes[offset + 1];
    const b2 = bytes[offset + 2];
    const b3 = bytes[offset + 3];
    const b4 = bytes[offset + 4];
    chars[out] = ALPHABET[(b0 >>> 3) & 0x1f];
    chars[out + 1] = ALPHABET[((b0 << 2) | (b1 >>> 6)) & 0x1f];
    chars[out + 2] = ALPHABET[(b1 >>> 1) & 0x1f];
    chars[out + 3] = ALPHABET[((b1 << 4) | (b2 >>> 4)) & 0x1f];
    chars[out + 4] = ALPHABET[((b2 << 1) | (b3 >>> 7)) & 0x1f];
    chars[out + 5] = ALPHABET[(b3 >>> 2) & 0x1f];
    chars[out + 6] = ALPHABET[((b3 << 3) | (b4 >>> 5)) & 0x1f];
    chars[out + 7] = ALPHABET[b4 & 0x1f];
  }
  return chars.join("");
}

function generateId(timestamp = Date.now()) {
  return `${encodeTime(timestamp)}${encodeRandom80(randomBytes(10))}`;
}

function percentile(values, percentile) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(
    sorted.length - 1,
    Math.ceil((percentile / 100) * sorted.length) - 1,
  );
  return Math.round(sorted[index] * 10) / 10;
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
    ...options,
  });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(
      `${command} ${args.join(" ")} failed (${result.status}): ${result.stderr}`,
    );
  return result;
}

class BenchServer {
  constructor(store, home, client) {
    this.store = store;
    this.home = home;
    this.client = client;
    this.pending = new Map();
    this.nextId = 0;
    this.stderr = "";
    this.startedAt = performance.now();
    this.child = spawn(process.execPath, [cli, "serve"], {
      env: {
        ...process.env,
        MEMOIR_HOME: store,
        MEMOIR_CLIENT: client,
        HOME: home,
        USERPROFILE: home,
      },
      windowsHide: true,
    });
    this.child.stderr.setEncoding("utf8").on("data", (part) => {
      this.stderr += part;
    });
    this.closed = new Promise((resolve) => {
      this.child.once("close", (code, signal) => resolve({ code, signal }));
    });
    this.closed.then(() => {
      for (const [, pending] of this.pending)
        pending.reject(new Error(`server ${this.client} exited`));
      this.pending.clear();
    });
    const lines = createInterface({ input: this.child.stdout });
    lines.on("line", (line) => {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      if (typeof message.id === "number" && this.pending.has(message.id)) {
        const pending = this.pending.get(message.id);
        this.pending.delete(message.id);
        clearTimeout(pending.timer);
        if (message.error) pending.reject(new Error(message.error.message));
        else pending.resolve(message.result);
      }
    });
  }

  request(method, params, timeoutMs = 20_000) {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`timed out waiting for ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
        (error) => {
          if (error) {
            clearTimeout(timer);
            this.pending.delete(id);
            reject(error);
          }
        },
      );
    });
  }

  async initialize() {
    await this.request("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "memoir-bench", version: "1" },
    }, 120_000);
    this.child.stdin.write(
      '{"jsonrpc":"2.0","method":"notifications/initialized"}\n',
    );
  }

  call(name, argumentsObject, timeoutMs = 20_000) {
    return this.request(
      "tools/call",
      { name, arguments: argumentsObject },
      timeoutMs,
    );
  }

  kill() {
    if (!this.child.killed) this.child.kill();
  }

  async close() {
    if (!this.child.stdin.destroyed) this.child.stdin.end();
    const winner = await Promise.race([
      this.closed,
      sleep(5_000).then(() => "timeout"),
    ]);
    if (winner === "timeout") {
      this.kill();
      await this.closed;
    }
  }
}

const root = await fs.mkdtemp(path.join(os.tmpdir(), "memoir-bench-"));
const store = path.join(root, "store");
const home = path.join(root, "home");
const projectDir = path.join(store, "projects", "bench");
const runId = Date.now().toString(36);

async function seedNotes(targetProjectDir, count) {
  const createdBase = Date.parse("2026-12-01T00:00:00.000Z");
  for (let start = 0; start < count; start += 200) {
    await Promise.all(
      Array.from({ length: Math.min(200, count - start) }, (_, offset) => {
        const n = start + offset;
        const id = generateId(createdBase + n);
        const created = new Date(createdBase + n).toISOString().replace(/\.\d{3}Z$/, "Z");
        const body = `Seed benchmark note ${n} seedtoken${n}.`;
        return fs.writeFile(
          path.join(targetProjectDir, `${id}.md`),
          `---\nid: ${id}\nproject: bench\ntags: []\nwriter: bench-seed\ncreated: ${created}\nstatus: active\n---\n${body}\n`,
        );
      }),
    );
  }
}

function benchEnv(targetStore, targetHome) {
  return {
    ...process.env,
    MEMOIR_HOME: targetStore,
    HOME: targetHome,
    USERPROFILE: targetHome,
  };
}

function reindexStore(targetStore, targetHome) {
  run(process.execPath, [cli, "reindex"], {
    env: benchEnv(targetStore, targetHome),
  });
}

/**
 * p95 latency for scoped searches over a seeded store: rare tokens match one
 * note, the common word "benchmark" matches every note. Returns per-type p95.
 */
async function measureScopedSearchP95(server, count, queries = 30) {
  const rareTimes = [];
  const commonTimes = [];
  const rareTokens = Math.min(10, count);
  for (let i = 0; i < queries; i += 1) {
    const rare = i % 2 === 0;
    const query = rare
      ? `seedtoken${count - 1 - ((i >> 1) % rareTokens)}`
      : "benchmark";
    const started = performance.now();
    const answer = await server.call(
      "search_memory",
      { query, project: "bench" },
      120_000,
    );
    if (answer.isError)
      throw new Error(`scoped search failed: ${JSON.stringify(answer)}`);
    (rare ? rareTimes : commonTimes).push(ms(started));
  }
  return {
    rareP95: percentile(rareTimes, 95),
    commonP95: percentile(commonTimes, 95),
    queries,
  };
}

/** --search-notes <N>: a dedicated store measured once and always removed. */
async function runDedicatedSearchBench(count) {
  const searchRoot = await fs.mkdtemp(
    path.join(os.tmpdir(), "memoir-bench-search-"),
  );
  try {
    const searchStore = path.join(searchRoot, "store");
    const searchHome = path.join(searchRoot, "home");
    const searchProjectDir = path.join(searchStore, "projects", "bench");
    await fs.mkdir(searchProjectDir, { recursive: true });
    await fs.mkdir(searchHome, { recursive: true });
    await fs.writeFile(
      path.join(searchStore, "permissions.yaml"),
      [
        "version: 1",
        "defaults:",
        "  read: false",
        "  write: false",
        "  projects: []",
        "clients:",
        "  bench-1:",
        "    read: true",
        "    write: true",
        '    projects: ["*"]',
        "",
      ].join("\n"),
    );
    const seedStart = performance.now();
    await seedNotes(searchProjectDir, count);
    const seedMs = ms(seedStart);
    // Commit the seed before reindexing, exactly like the main bench does.
    // Otherwise reindex adopts every untracked note with an individual git
    // commit, which costs far more than the indexing being measured.
    run("git", ["init", "-q", "-b", "main"], { cwd: searchStore });
    run("git", ["config", "user.name", "Memoir Bench"], { cwd: searchStore });
    run("git", ["config", "user.email", "bench@example.invalid"], {
      cwd: searchStore,
    });
    run("git", ["config", "core.autocrlf", "false"], { cwd: searchStore });
    run("git", ["add", "--", "projects"], { cwd: searchStore });
    run("git", ["commit", "-q", "-m", "seed benchmark notes"], {
      cwd: searchStore,
    });
    const indexStart = performance.now();
    reindexStore(searchStore, searchHome);
    const indexMs = ms(indexStart);
    const server = new BenchServer(searchStore, searchHome, "bench-1");
    try {
      await server.initialize();
      const { rareP95, commonP95, queries } = await measureScopedSearchP95(
        server,
        count,
      );
      return { seedMs, indexMs, rareP95, commonP95, queries };
    } finally {
      await server.close();
    }
  } finally {
    await fs.rm(searchRoot, {
      recursive: true,
      force: true,
      maxRetries: 5,
    });
  }
}
const results = {
  date: new Date().toISOString(),
  node: process.version,
  platform: `${process.platform} ${process.arch}`,
  notesSeeded: noteCount,
  savesPerProcess,
  processes: 3,
};

try {
  await fs.mkdir(projectDir, { recursive: true });
  await fs.mkdir(home, { recursive: true });
  await fs.writeFile(
    path.join(store, "permissions.yaml"),
    [
      "version: 1",
      "defaults:",
      "  read: false",
      "  write: false",
      "  projects: []",
      "clients:",
      ...[1, 2, 3].flatMap((n) => [
        `  bench-${n}:`,
        "    read: true",
        "    write: true",
        '    projects: ["*"]',
      ]),
      "",
    ].join("\n"),
  );

  const seedStart = performance.now();
  await seedNotes(projectDir, noteCount);
  results.seedWriteMs = ms(seedStart);

  const gitStart = performance.now();
  run("git", ["init", "-q", "-b", "main"], { cwd: store });
  run("git", ["config", "user.name", "Memoir Bench"], { cwd: store });
  run("git", ["config", "user.email", "bench@example.invalid"], { cwd: store });
  run("git", ["config", "core.autocrlf", "false"], { cwd: store });
  run("git", ["add", "--", "projects"], { cwd: store });
  run("git", ["commit", "-q", "-m", "seed benchmark notes"], { cwd: store });
  results.seedGitCommitMs = ms(gitStart);

  const reindexStart = performance.now();
  run(process.execPath, [cli, "reindex"], {
    env: {
      ...process.env,
      MEMOIR_HOME: store,
      HOME: home,
      USERPROFILE: home,
    },
  });
  results.initialReindexMs = ms(reindexStart);

  const servers = [1, 2, 3].map(
    (n) => new BenchServer(store, home, `bench-${n}`),
  );
  try {
    results.coldStartToFirstAnswerMs = {};
    await Promise.all(
      servers.map(async (server) => {
        await server.initialize();
        const answer = await server.call("search_memory", {
          query: "seedtoken0",
          project: "bench",
        }, 120_000);
        if (answer.isError) throw new Error(`initial search failed: ${JSON.stringify(answer)}`);
        results.coldStartToFirstAnswerMs[server.client] = ms(server.startedAt);
      }),
    );

    const acknowledged = [];
    const saveTimes = [];
    const saveErrors = {};
    let lockTimeouts = 0;
    await Promise.all(
      servers.map(async (server, serverIndex) => {
        for (let n = 0; n < savesPerProcess; n += 1) {
          const token = `benchtoken${runId}${serverIndex}x${n}`;
          const started = performance.now();
          try {
            const result = await server.call("save_memory", {
              project: "bench",
              content: longWords
                ? // 12 distinct words so findSimilar has real work to do.
                  `Concurrent benchmark save ${token} alpha bravo charlie delta echo foxtrot golf hotel india juliet.`
                : `Concurrent benchmark save ${token}.`,
              tags: ["bench-save"],
            });
            saveTimes.push(ms(started));
            if (result.isError) {
              const code = result.structuredContent?.error?.code ?? "ERROR";
              saveErrors[code] = (saveErrors[code] ?? 0) + 1;
              if (code === "LOCK_TIMEOUT") lockTimeouts += 1;
            } else {
              acknowledged.push({
                id: result.structuredContent.id,
                token,
                writer: server.client,
              });
            }
          } catch {
            saveTimes.push(ms(started));
            saveErrors.REQUEST = (saveErrors.REQUEST ?? 0) + 1;
          }
        }
      }),
    );
    results.acknowledgedSaves = acknowledged.length;
    results.saveMs = {
      p50: percentile(saveTimes, 50),
      p95: percentile(saveTimes, 95),
      count: saveTimes.length,
    };
    results.saveErrors = saveErrors;
    results.lockTimeouts = lockTimeouts;

    const missingCrossProcess = [];
    for (const save of acknowledged) {
      for (const server of servers.filter((s) => s.client !== save.writer)) {
        const result = await server.call("search_memory", {
          query: save.token,
          project: "bench",
        });
        const found = !result.isError &&
          result.structuredContent.results.some((item) => item.id === save.id);
        if (!found)
          missingCrossProcess.push({
            id: save.id,
            writer: save.writer,
            reader: server.client,
          });
      }
    }
    results.crossProcess = {
      checkedPairs: acknowledged.length * 2,
      missing: missingCrossProcess.length,
      missingExamples: missingCrossProcess.slice(0, 5),
    };

    // Search latency on the seeded store: rare token and the common word
    // "benchmark" (present in every seeded note), 20 queries mixed.
    {
      const rareTimes = [];
      const commonTimes = [];
      const rareTokens = Math.min(10, noteCount);
      for (let i = 0; i < 20; i += 1) {
        const rare = i % 2 === 0;
        const query = rare
          ? `seedtoken${noteCount - 1 - ((i >> 1) % rareTokens)}`
          : "benchmark";
        const started = performance.now();
        const answer = await servers[1].call("search_memory", {
          query,
          project: "bench",
        });
        if (answer.isError)
          throw new Error(`seeded search failed: ${JSON.stringify(answer)}`);
        (rare ? rareTimes : commonTimes).push(ms(started));
      }
      results.searchP95Ms = {
        rare: percentile(rareTimes, 95),
        common: percentile(commonTimes, 95),
        queries: 20,
      };
    }

    const victim = servers[0];
    const victimToken = `killtoken${runId}`;
    const victimSave = victim.call("save_memory", {
      project: "bench",
      content: `Concurrent benchmark save ${victimToken}.`,
      tags: ["bench-save"],
    }).catch((error) => ({ killedRequestError: String(error) }));
    let killObservedInLock = false;
    const lockPath = path.join(store, LOCK_FILE);
    const killWaitStart = performance.now();
    while (performance.now() - killWaitStart < 5_000) {
      if (await fs.stat(lockPath).then(() => true, () => false)) {
        killObservedInLock = true;
        victim.kill();
        break;
      }
      await sleep(1);
    }
    if (!killObservedInLock) victim.kill();
    await victim.closed;
    await victimSave;
    results.killTest = { killedWhileLockHeld: killObservedInLock };

    // Honest recovery measurement: start the replacement server right away and
    // poll a real save every 50 ms until the write actually succeeds (max
    // 35 s). A killed writer cannot refresh its lease, so on v0.2.3 this waits
    // out the store's 30-second stale-lock threshold; once OS-backed locking
    // lands, the first probe succeeds in well under a second.
    const killedAt = performance.now();
    const replacement = new BenchServer(store, home, victim.client);
    servers[0] = replacement;
    await replacement.initialize();
    const recoveryToken = `recoverytoken${runId}`;
    let recovered = false;
    for (;;) {
      const probe = await replacement
        .call(
          "save_memory",
          {
            project: "bench",
            content: `Recovery probe save ${recoveryToken}.`,
            tags: ["bench-save"],
          },
          45_000,
        )
        .catch(() => ({ isError: true }));
      if (!probe.isError) {
        recovered = true;
        break;
      }
      if (performance.now() - killedAt >= 35_000) break;
      await sleep(50);
    }
    results.recoveryWaitMs = recovered ? ms(killedAt) : null;
    results.recoveryProbeSucceeded = recovered;

    const rebuildStart = performance.now();
    run(process.execPath, [cli, "reindex"], {
      env: {
        ...process.env,
        MEMOIR_HOME: store,
        HOME: home,
        USERPROFILE: home,
      },
    });
    results.rebuildAfterKillMs = ms(rebuildStart);

    const missingAcknowledged = [];
    if (acknowledged.length > 0) {
      const db = new DatabaseSync(path.join(store, ".index", "index.sqlite"), {
        readOnly: true,
      });
      try {
        const query = db.prepare("SELECT id FROM memories WHERE id = ?");
        for (const save of acknowledged) {
          if (!query.get(save.id)) missingAcknowledged.push(save.id);
        }
      } finally {
        db.close();
      }
    }
    results.acknowledgedAfterRebuild = {
      checked: acknowledged.length,
      missing: missingAcknowledged.length,
      missingExamples: missingAcknowledged.slice(0, 5),
    };
  } finally {
    await Promise.allSettled(servers.map((server) => server.close()));
  }

  if (searchNotes > 0) {
    results.searchBench = {
      notes: searchNotes,
      ...(await runDedicatedSearchBench(searchNotes)),
    };
  }

  const lines = [
    "# Performance benchmark",
    "",
    `Date: ${results.date}`,
    `Machine: ${results.platform}, ${results.node}`,
    "",
    `Method: seeded ${noteCount.toLocaleString("en-US")} active notes directly as files, committed that seed, rebuilt the index, started three MCP server processes at the same time, then saved concurrently (${savesPerProcess} saves per process${longWords ? ", 12-word bodies to exercise findSimilar" : ""}). Cold start is spawn to the first successful search answer, including MCP initialization. After the concurrent run, one writer was killed while it held the write lock; a replacement server then polled a real save every 50 ms until the write succeeded (35 s cap), which is the measured stale-lock recovery wait. Finally the store was reindexed, and every acknowledged save id was checked in the rebuilt index.`,
    "",
    "| Measurement | Result |",
    "|---|---:|",
    `| Seed write time | ${results.seedWriteMs} ms |`,
    `| Seed git commit time | ${results.seedGitCommitMs} ms |`,
    `| Initial index build | ${results.initialReindexMs} ms |`,
    `| Cold start, bench-1 | ${results.coldStartToFirstAnswerMs["bench-1"]} ms |`,
    `| Cold start, bench-2 | ${results.coldStartToFirstAnswerMs["bench-2"]} ms |`,
    `| Cold start, bench-3 | ${results.coldStartToFirstAnswerMs["bench-3"]} ms |`,
    `| Save p50 | ${results.saveMs.p50} ms (${results.saveMs.count} attempted) |`,
    `| Save p95 | ${results.saveMs.p95} ms |`,
    `| Search p95, rare token (seeded store) | ${results.searchP95Ms.rare} ms |`,
    `| Search p95, common word "benchmark" (seeded store) | ${results.searchP95Ms.common} ms |`,
    `| Lock timeouts | ${results.lockTimeouts} |`,
    `| Acknowledged saves | ${results.acknowledgedSaves} |`,
    `| Cross-process findability | ${results.crossProcess.checkedPairs - results.crossProcess.missing}/${results.crossProcess.checkedPairs} reader pairs |`,
    `| Writer killed while lock held | ${results.killTest.killedWhileLockHeld ? "yes" : "no"} |`,
    `| Stale-lock recovery wait | ${results.recoveryWaitMs === null ? "no write within 35 s" : `${results.recoveryWaitMs} ms`} |`,
    `| Rebuild after kill | ${results.rebuildAfterKillMs} ms |`,
    `| Acknowledged ids present after rebuild | ${results.acknowledgedAfterRebuild.checked - results.acknowledgedAfterRebuild.missing}/${results.acknowledgedAfterRebuild.checked} |`,
  ];
  if (results.searchBench) {
    lines.push(
      `| Search bench notes (--search-notes) | ${results.searchBench.notes.toLocaleString("en-US")} |`,
      `| Search bench seed write time | ${results.searchBench.seedMs} ms |`,
      `| Search bench index build | ${results.searchBench.indexMs} ms |`,
      `| Search bench p95, rare token | ${results.searchBench.rareP95} ms |`,
      `| Search bench p95, common word "benchmark" | ${results.searchBench.commonP95} ms |`,
    );
  }
  lines.push(
    "",
    `Save errors: ${Object.keys(results.saveErrors).length === 0 ? "none" : JSON.stringify(results.saveErrors)}.`,
    "",
  );
  if (results.crossProcess.missing > 0)
    lines.push(`Missing cross-process examples: ${JSON.stringify(results.crossProcess.missingExamples)}`, "");
  if (results.acknowledgedAfterRebuild.missing > 0)
    lines.push(`Missing acknowledged-id examples: ${JSON.stringify(results.acknowledgedAfterRebuild.missingExamples)}`, "");

  const report = `${lines.join("\n")}\n`;
  if (outFile) {
    await fs.mkdir(path.dirname(outFile), { recursive: true });
    await fs.writeFile(outFile, report);
  }
  process.stdout.write(report);
  process.stderr.write(`Benchmark store ${keep ? "kept" : "removed"}: ${store}\n`);
} finally {
  if (!keep) await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
}
