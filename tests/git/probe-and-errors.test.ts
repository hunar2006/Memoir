import type * as ChildProcessModule from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import util from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { execFileMock } = vi.hoisted(() => ({
  execFileMock: vi.fn(),
}));

vi.mock("node:child_process", () => ({
  execFile: execFileMock,
}));

import {
  GIT_ERROR_CODES,
  GIT_FAILURE_REASONS,
  GIT_UNAVAILABLE_STDERR_LINE,
  GIT_UNAVAILABLE_WARNING,
  GitError,
  createGitProcessState,
  createStoreGit,
  resetProcessGitState,
} from "../../src/git/index.js";
import { runHermeticGit } from "../../src/git/runner.js";

const VALID_ID = "01JF8ZQ3M4N5P6R7S8T9V0W1X2";

type ExecCallback = (
  error: Error | null,
  stdout: string,
  stderr: string,
) => void;

function mockExecFileCallback(
  handler: (
    file: string,
    args: readonly string[],
    options: Record<string, unknown>,
  ) => { error?: Error | null; stdout?: string; stderr?: string },
): void {
  execFileMock.mockImplementation(
    (
      file: string,
      args: readonly string[],
      options: Record<string, unknown>,
      callback: ExecCallback,
    ) => {
      const outcome = handler(file, args, options);
      queueMicrotask(() => {
        callback(
          outcome.error ?? null,
          outcome.stdout ?? "",
          outcome.stderr ?? "",
        );
      });
      return {} as never;
    },
  );
}

describe("git probe caching, warning lifecycle, and error redaction", () => {
  const tempDirs: string[] = [];

  beforeEach(() => {
    execFileMock.mockReset();
    resetProcessGitState();
  });

  afterEach(async () => {
    resetProcessGitState();
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 50,
      });
    }
  });

  it("probes git --version once per process via execFile without shell and caches concurrent calls across clients", async () => {
    mockExecFileCallback(() => ({ stdout: "git version 2.50.0\n" }));

    const clientA = createStoreGit();
    const clientB = createStoreGit();
    const [r1, r2, r3] = await Promise.all([
      clientA.probe(),
      clientB.probe(),
      clientA.probe(),
    ]);
    const r4 = await clientB.probe();

    expect(r1).toEqual({ available: true });
    expect(r2).toEqual({ available: true });
    expect(r3).toEqual({ available: true });
    expect(r4).toEqual({ available: true });

    expect(execFileMock).toHaveBeenCalledTimes(1);
    const [file, args, options] = execFileMock.mock.calls[0] as [
      string,
      string[],
      Record<string, unknown>,
    ];
    expect(file).toBe("git");
    expect(args).toEqual(["--version"]);
    expect(options.shell).toBeUndefined();
    expect(options.windowsHide).toBe(true);
  });

  it("shares GIT_UNAVAILABLE probe and once-per-process warning across two clients after startup probe, while supporting isolated test state", async () => {
    const store = await fs.mkdtemp(path.join(os.tmpdir(), "memoir-git-miss-"));
    tempDirs.push(store);
    const notePath = path.join(store, "projects", "alpha", `${VALID_ID}.md`);
    await fs.mkdir(path.dirname(notePath), { recursive: true });
    await fs.writeFile(notePath, "test note\n", "utf8");

    const enoent = Object.assign(new Error("spawn git ENOENT"), {
      code: "ENOENT",
    });
    mockExecFileCallback(() => ({ error: enoent }));

    const stderrLines: string[] = [];
    const clientA = createStoreGit({
      stderr: (line) => stderrLines.push(line),
    });
    const clientB = createStoreGit({
      stderr: (line) => stderrLines.push(line),
    });

    // Startup probes on both clients share a single git --version invocation and do not consume the warning.
    expect(await clientA.probe()).toEqual({ available: false });
    expect(await clientB.probe()).toEqual({ available: false });
    expect(stderrLines).toEqual([]);
    expect(execFileMock).toHaveBeenCalledTimes(1);

    // First save on clientA emits the single process-wide warning and stderr line.
    const first = await clientA.commitSave(store, {
      filePath: notePath,
      writer: "claude-code",
      id: VALID_ID,
      project: "alpha",
      status: "active",
    });
    expect(first).toEqual({
      status: "unavailable",
      warning: GIT_UNAVAILABLE_WARNING,
    });
    expect("commit" in first).toBe(false);
    expect(stderrLines).toEqual([GIT_UNAVAILABLE_STDERR_LINE]);

    // Second client in the same process gets neither warning nor second stderr line nor second probe.
    const secondClientSave = await clientB.commitSave(store, {
      filePath: notePath,
      writer: "claude-code",
      id: VALID_ID,
      project: "alpha",
      status: "active",
    });
    expect(secondClientSave).toEqual({ status: "unavailable" });
    expect("warning" in secondClientSave).toBe(false);
    expect(stderrLines).toEqual([GIT_UNAVAILABLE_STDERR_LINE]);

    const thirdHold = await clientA.commitHold(store, {
      filePath: notePath,
      writer: "cursor",
      id: VALID_ID,
      project: "alpha",
      flags: ["approval-bypass"],
    });
    expect(thirdHold).toEqual({ status: "unavailable" });
    expect(stderrLines).toEqual([GIT_UNAVAILABLE_STDERR_LINE]);

    // Still only a single git --version probe across both process-default clients.
    expect(execFileMock).toHaveBeenCalledTimes(1);

    // Explicit isolated state lets tests run independent lifecycles without process restarts.
    const isolatedStderr: string[] = [];
    const isolatedGit = createStoreGit({
      processState: createGitProcessState(),
      stderr: (line) => isolatedStderr.push(line),
    });
    const isolatedFirst = await isolatedGit.commitSave(store, {
      filePath: notePath,
      writer: "claude-code",
      id: VALID_ID,
      project: "alpha",
      status: "active",
    });
    expect(isolatedFirst).toEqual({
      status: "unavailable",
      warning: GIT_UNAVAILABLE_WARNING,
    });
    expect(isolatedStderr).toEqual([GIT_UNAVAILABLE_STDERR_LINE]);
    expect(execFileMock).toHaveBeenCalledTimes(2);
  });

  it("treats non-ENOENT probe errors as GIT_FAILED and caches the failed probe without retrying", async () => {
    const store = await fs.mkdtemp(path.join(os.tmpdir(), "memoir-git-fail-"));
    tempDirs.push(store);
    const notePath = path.join(store, "projects", "alpha", `${VALID_ID}.md`);
    await fs.mkdir(path.dirname(notePath), { recursive: true });
    await fs.writeFile(notePath, "test note\n", "utf8");

    const marker = "PROBE_SECRET_LEAK_7788";
    const broken = Object.assign(new Error(`fatal: broken binary ${marker}`), {
      code: 128,
      stderr: `fatal: stderr secret ${marker}\n`,
      stdout: `stdout secret ${marker}\n`,
    });
    mockExecFileCallback(() => ({ error: broken }));

    const stderrLines: string[] = [];
    const clientA = createStoreGit({
      stderr: (line) => stderrLines.push(line),
    });
    const clientB = createStoreGit({
      stderr: (line) => stderrLines.push(line),
    });

    const result1 = await clientA.commitSave(store, {
      filePath: notePath,
      writer: "claude-code",
      id: VALID_ID,
      project: "alpha",
      status: "active",
    });
    const result2 = await clientB.commitSave(store, {
      filePath: notePath,
      writer: "claude-code",
      id: VALID_ID,
      project: "alpha",
      status: "active",
    });

    expect(execFileMock).toHaveBeenCalledTimes(1);
    expect(result1.status).toBe("failed");
    expect(result2.status).toBe("failed");
    expect(stderrLines).toEqual([]);
    if (result1.status === "failed") {
      expect(result1.error).toBeInstanceOf(GitError);
      expect(result1.error.code).toBe(GIT_ERROR_CODES.GIT_FAILED);
      expect(result1.error.exitCode).toBe(128);
      expect(result1.error.message).not.toContain(marker);
      expect(String(result1.error)).not.toContain(marker);
      expect(JSON.stringify(result1.error)).not.toContain(marker);
      expect(
        util.inspect(result1.error, { showHidden: true, depth: null }),
      ).not.toContain(marker);
      expect("cause" in result1.error).toBe(false);
    }
  });

  it("classifies timeout and maxBuffer failures with zero stderr/stdout leakage", async () => {
    const marker = "SENSITIVE_OUTPUT_MARKER_3344";

    const timeoutError = Object.assign(new Error(`timed out ${marker}`), {
      killed: true,
      signal: "SIGTERM",
      stderr: `stderr ${marker}`,
      stdout: `stdout ${marker}`,
    });
    mockExecFileCallback(() => ({ error: timeoutError }));

    const timeoutResult = await runHermeticGit({
      args: ["--version"],
      includeRepoOverrides: false,
      timeoutMs: 50,
    });
    expect(timeoutResult.ok).toBe(false);
    if (!timeoutResult.ok && !timeoutResult.missing) {
      expect(timeoutResult.error.code).toBe(GIT_ERROR_CODES.GIT_FAILED);
      expect(timeoutResult.error.reason).toBe(GIT_FAILURE_REASONS.TIMEOUT);
      expect(
        util.inspect(timeoutResult.error, { showHidden: true, depth: null }),
      ).not.toContain(marker);
    }

    const maxBufError = Object.assign(new Error(`maxBuffer ${marker}`), {
      code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
      stderr: `stderr ${marker}`,
      stdout: `stdout ${marker}`,
    });
    mockExecFileCallback(() => ({ error: maxBufError }));

    const maxBufResult = await runHermeticGit({
      args: ["--version"],
      includeRepoOverrides: false,
      maxBufferBytes: 1024,
    });
    expect(maxBufResult.ok).toBe(false);
    if (!maxBufResult.ok && !maxBufResult.missing) {
      expect(maxBufResult.error.code).toBe(GIT_ERROR_CODES.GIT_FAILED);
      expect(maxBufResult.error.reason).toBe(
        GIT_FAILURE_REASONS.OUTPUT_TOO_LARGE,
      );
      expect(
        util.inspect(maxBufResult.error, { showHidden: true, depth: null }),
      ).not.toContain(marker);
    }
  });

  it("verifies real HEAD state when update-ref errors after committing, and reports OUTCOME_INDETERMINATE if HEAD cannot be verified", async () => {
    const actualChildProcess =
      await vi.importActual<typeof ChildProcessModule>("node:child_process");

    const store = await fs.mkdtemp(
      path.join(os.tmpdir(), "memoir-git-post-commit-"),
    );
    tempDirs.push(store);
    const note1 = path.join(store, "projects", "alpha", `${VALID_ID}.md`);
    await fs.mkdir(path.dirname(note1), { recursive: true });
    await fs.writeFile(
      note1,
      "Committed despite update-ref timeout.\n",
      "utf8",
    );

    // Case 1: update-ref actually commits to real HEAD, then returns a synthetic TIMEOUT error.
    let interceptedUpdateRef = false;
    execFileMock.mockImplementation(
      (
        file: string,
        args: readonly string[],
        options: ChildProcessModule.ExecFileOptionsWithStringEncoding,
        callback: ExecCallback,
      ) => {
        const isUpdateRef = args.includes("update-ref");
        return actualChildProcess.execFile(
          file,
          args,
          options,
          (err, stdout, stderr) => {
            if (isUpdateRef && err === null) {
              interceptedUpdateRef = true;
              const timeoutErr = Object.assign(new Error("simulated timeout"), {
                killed: true,
                signal: "SIGTERM",
              });
              callback(timeoutErr, stdout, stderr);
              return;
            }
            callback(err, stdout, stderr);
          },
        );
      },
    );

    const git = createStoreGit({ processState: createGitProcessState() });
    const save1 = await git.commitSave(store, {
      filePath: note1,
      writer: "claude-code",
      id: VALID_ID,
      project: "alpha",
      status: "active",
    });

    expect(interceptedUpdateRef).toBe(true);
    expect(save1.status).toBe("committed");
    if (save1.status !== "committed") return;

    // Verify real HEAD matches returned OID and index is clean.
    execFileMock.mockImplementation(
      actualChildProcess.execFile as unknown as typeof execFileMock,
    );
    const realHead = await runHermeticGit({
      cwd: store,
      args: ["rev-parse", "HEAD"],
    });
    expect(realHead.ok).toBe(true);
    if (realHead.ok) {
      expect(realHead.stdout.trim()).toBe(save1.commit);
    }
    const realStatus = await runHermeticGit({
      cwd: store,
      args: ["status", "--porcelain=v1"],
    });
    expect(realStatus.ok).toBe(true);
    if (realStatus.ok) {
      expect(realStatus.stdout.trim()).toBe("");
    }

    // Case 2: update-ref errors AND the post-update-ref HEAD check also fails -> OUTCOME_INDETERMINATE.
    const id2 = "01JF8ZQ3M4N5P6R7S8T9V0W1X3";
    const note2 = path.join(store, "projects", "alpha", `${id2}.md`);
    await fs.writeFile(note2, "Indeterminate outcome note.\n", "utf8");

    let updateRefSeen = false;
    execFileMock.mockImplementation(
      (
        file: string,
        args: readonly string[],
        options: ChildProcessModule.ExecFileOptionsWithStringEncoding,
        callback: ExecCallback,
      ) => {
        if (args.includes("update-ref")) {
          updateRefSeen = true;
          return actualChildProcess.execFile(
            file,
            args,
            options,
            (_err, stdout, stderr) => {
              const timeoutErr = Object.assign(new Error("simulated timeout"), {
                killed: true,
                signal: "SIGTERM",
              });
              callback(timeoutErr, stdout, stderr);
            },
          );
        }
        if (updateRefSeen && args.includes("rev-parse")) {
          queueMicrotask(() => {
            const readErr = Object.assign(new Error("HEAD read failed"), {
              code: 128,
            });
            callback(readErr, "", "");
          });
          return {} as never;
        }
        return actualChildProcess.execFile(file, args, options, callback);
      },
    );

    const save2 = await git.commitSave(store, {
      filePath: note2,
      writer: "claude-code",
      id: id2,
      project: "alpha",
      status: "active",
    });

    expect(save2.status).toBe("failed");
    if (save2.status === "failed") {
      expect(save2.error.code).toBe(GIT_ERROR_CODES.GIT_FAILED);
      expect(save2.error.reason).toBe(
        GIT_FAILURE_REASONS.OUTCOME_INDETERMINATE,
      );
    }
  });

  it("treats successful ref updates as committed on immediate successor or checkout, verifies original ref on ambiguous errors, and reports indexSyncError on post-update lock or staging races", async () => {
    const actualChildProcess =
      await vi.importActual<typeof ChildProcessModule>("node:child_process");

    const runRealGit = (
      cwd: string,
      args: readonly string[],
      extraEnv: Record<string, string> = {},
    ): string => {
      const res = actualChildProcess.execFileSync("git", [...args], {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        env: {
          ...process.env,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
          GIT_AUTHOR_NAME: "rival",
          GIT_AUTHOR_EMAIL: "rival@memoir.invalid",
          GIT_COMMITTER_NAME: "rival",
          GIT_COMMITTER_EMAIL: "rival@memoir.invalid",
          ...extraEnv,
        },
      });
      return res.trim();
    };

    const store = await fs.mkdtemp(
      path.join(os.tmpdir(), "memoir-git-post-update-races-"),
    );
    tempDirs.push(store);

    runRealGit(store, ["-c", "init.defaultBranch=main", "init", "--template="]);
    await fs.mkdir(path.join(store, "projects", "alpha"), { recursive: true });
    await fs.writeFile(path.join(store, "seed.txt"), "seed\n", "utf8");
    runRealGit(store, ["add", "--", "seed.txt"]);
    runRealGit(store, ["commit", "--no-verify", "-m", "seed"]);
    runRealGit(store, ["branch", "other"]);

    const git = createStoreGit({ processState: createGitProcessState() });

    const installPostUpdateHook = (
      onAfterUpdateRef: () => void,
      options: { readonly simulateTimeout?: boolean; readonly skipUpdateRef?: boolean } = {},
    ): void => {
      let triggered = false;
      execFileMock.mockImplementation(
        (
          file: string,
          args: readonly string[],
          execOpts: ChildProcessModule.ExecFileOptionsWithStringEncoding,
          callback: ExecCallback,
        ) => {
          const isUpdateRef = args.includes("update-ref");
          if (isUpdateRef && options.skipUpdateRef) {
            triggered = true;
            queueMicrotask(() => {
              onAfterUpdateRef();
              const timeoutErr = Object.assign(new Error("simulated timeout"), {
                killed: true,
                signal: "SIGTERM",
              });
              callback(timeoutErr, "", "");
            });
            return {} as never;
          }
          return actualChildProcess.execFile(
            file,
            args,
            execOpts,
            (err, stdout, stderr) => {
              if (isUpdateRef && err === null && !triggered) {
                triggered = true;
                onAfterUpdateRef();
                if (options.simulateTimeout) {
                  const timeoutErr = Object.assign(
                    new Error("simulated timeout"),
                    {
                      killed: true,
                      signal: "SIGTERM",
                    },
                  );
                  callback(timeoutErr, stdout, stderr);
                  return;
                }
              }
              callback(err, stdout, stderr);
            },
          );
        },
      );
    };

    // 1. Blocker 1a: Successor commit lands immediately after a SUCCESSFUL update-ref -> MUST return committed!
    const id1 = "01JF8ZQ3M4N5P6R7S8T9V0W1A1";
    const note1 = path.join(store, "projects", "alpha", `${id1}.md`);
    await fs.writeFile(note1, "Committed then successor.\n", "utf8");
    let successorSha = "";
    installPostUpdateHook(() => {
      const succFile = path.join(store, "successor.txt");
      actualChildProcess.execFileSync(
        process.execPath,
        ["-e", `require("node:fs").writeFileSync(${JSON.stringify(succFile)}, "s1\\n")`],
        { windowsHide: true },
      );
      runRealGit(store, ["add", "--", "successor.txt"]);
      runRealGit(store, ["commit", "--no-verify", "-m", "successor"]);
      successorSha = runRealGit(store, ["rev-parse", "refs/heads/main"]);
    });
    const res1 = await git.commitSave(store, {
      filePath: note1,
      writer: "claude-code",
      id: id1,
      project: "alpha",
      status: "active",
    });
    expect(res1.status).toBe("committed");
    if (res1.status !== "committed") return;
    expect(res1.commit).not.toBe(successorSha);
    expect(runRealGit(store, ["rev-parse", `${successorSha}^`])).toBe(
      res1.commit,
    );
    expect(res1.indexSyncError?.reason).toBe(
      GIT_FAILURE_REASONS.INDEX_SYNC_FAILED,
    );

    // 2. Blocker 1b: Branch checkout happens immediately after a SUCCESSFUL update-ref -> MUST return committed!
    const id2 = "01JF8ZQ3M4N5P6R7S8T9V0W1A2";
    const note2 = path.join(store, "projects", "alpha", `${id2}.md`);
    await fs.writeFile(note2, "Committed then checkout.\n", "utf8");
    installPostUpdateHook(() => {
      runRealGit(store, ["checkout", "-f", "other"]);
    });
    const res2 = await git.commitSave(store, {
      filePath: note2,
      writer: "claude-code",
      id: id2,
      project: "alpha",
      status: "active",
    });
    expect(res2.status).toBe("committed");
    if (res2.status !== "committed") return;
    expect(runRealGit(store, ["rev-parse", "refs/heads/main"])).toBe(
      res2.commit,
    );
    expect(res2.indexSyncError?.reason).toBe(
      GIT_FAILURE_REASONS.INDEX_SYNC_FAILED,
    );
    runRealGit(store, ["checkout", "-f", "main"]);

    // 3. Blocker 1c: Ambiguous update-ref error + immediate checkout on symbolic branch -> verify original ref -> committed!
    const id3 = "01JF8ZQ3M4N5P6R7S8T9V0W1A3";
    const note3 = path.join(store, "projects", "alpha", `${id3}.md`);
    await fs.writeFile(note3, "Timeout then checkout.\n", "utf8");
    installPostUpdateHook(
      () => {
        runRealGit(store, ["checkout", "-f", "other"]);
      },
      { simulateTimeout: true },
    );
    const res3 = await git.commitSave(store, {
      filePath: note3,
      writer: "claude-code",
      id: id3,
      project: "alpha",
      status: "active",
    });
    expect(res3.status).toBe("committed");
    if (res3.status !== "committed") return;
    expect(runRealGit(store, ["rev-parse", "refs/heads/main"])).toBe(
      res3.commit,
    );
    runRealGit(store, ["checkout", "-f", "main"]);

    // 4. Blocker 1d: Ambiguous update-ref error + immediate successor on symbolic branch -> verify ancestor -> committed!
    const id4 = "01JF8ZQ3M4N5P6R7S8T9V0W1A4";
    const note4 = path.join(store, "projects", "alpha", `${id4}.md`);
    await fs.writeFile(note4, "Timeout then successor.\n", "utf8");
    installPostUpdateHook(
      () => {
        const succFile = path.join(store, "successor2.txt");
        actualChildProcess.execFileSync(
          process.execPath,
          ["-e", `require("node:fs").writeFileSync(${JSON.stringify(succFile)}, "s2\\n")`],
          { windowsHide: true },
        );
        runRealGit(store, ["add", "--", "successor2.txt"]);
        runRealGit(store, ["commit", "--no-verify", "-m", "successor2"]);
      },
      { simulateTimeout: true },
    );
    const res4 = await git.commitSave(store, {
      filePath: note4,
      writer: "claude-code",
      id: id4,
      project: "alpha",
      status: "active",
    });
    expect(res4.status).toBe("committed");
    if (res4.status !== "committed") return;
    const tip4 = runRealGit(store, ["rev-parse", "refs/heads/main"]);
    expect(runRealGit(store, ["rev-parse", `${tip4}^`])).toBe(res4.commit);

    // 5. Blocker 1e: Ambiguous update-ref error on detached HEAD + immediate checkout -> non-application cannot be proved -> OUTCOME_INDETERMINATE!
    runRealGit(store, ["checkout", "--detach", "HEAD"]);
    const id5 = "01JF8ZQ3M4N5P6R7S8T9V0W1A5";
    const note5 = path.join(store, "projects", "alpha", `${id5}.md`);
    await fs.writeFile(note5, "Detached timeout then checkout.\n", "utf8");
    installPostUpdateHook(
      () => {
        runRealGit(store, ["checkout", "-f", "other"]);
      },
      { simulateTimeout: true },
    );
    const res5 = await git.commitSave(store, {
      filePath: note5,
      writer: "claude-code",
      id: id5,
      project: "alpha",
      status: "active",
    });
    expect(res5.status).toBe("failed");
    if (res5.status === "failed") {
      expect(res5.error.reason).toBe(GIT_FAILURE_REASONS.OUTCOME_INDETERMINATE);
    }
    runRealGit(store, ["checkout", "-f", "main"]);

    // 6. Blocker 1f: Ambiguous update-ref timeout where ref did not move -> still OUTCOME_INDETERMINATE!
    const id6 = "01JF8ZQ3M4N5P6R7S8T9V0W1A6";
    const note6 = path.join(store, "projects", "alpha", `${id6}.md`);
    await fs.writeFile(note6, "Timeout without apply.\n", "utf8");
    installPostUpdateHook(() => {}, { skipUpdateRef: true });
    const res6 = await git.commitSave(store, {
      filePath: note6,
      writer: "claude-code",
      id: id6,
      project: "alpha",
      status: "active",
    });
    expect(res6.status).toBe("failed");
    if (res6.status === "failed") {
      expect(res6.error.reason).toBe(GIT_FAILURE_REASONS.OUTCOME_INDETERMINATE);
    }

    // 7. Blocker 3a: Holding .git/index.lock immediately after update-ref -> committed WITH explicit indexSyncError!
    const id7 = "01JF8ZQ3M4N5P6R7S8T9V0W1A7";
    const note7 = path.join(store, "projects", "alpha", `${id7}.md`);
    await fs.writeFile(note7, "Lock held after update-ref.\n", "utf8");
    const indexLockPath = path.join(store, ".git", "index.lock");
    installPostUpdateHook(() => {
      actualChildProcess.execFileSync(
        process.execPath,
        ["-e", `require("node:fs").writeFileSync(${JSON.stringify(indexLockPath)}, "held\\n")`],
        { windowsHide: true },
      );
    });
    const res7 = await git.commitSave(store, {
      filePath: note7,
      writer: "claude-code",
      id: id7,
      project: "alpha",
      status: "active",
    });
    await expect(fs.access(indexLockPath)).resolves.toBeUndefined();
    await fs.rm(indexLockPath, { force: true });
    expect(res7.status).toBe("committed");
    if (res7.status !== "committed") return;
    expect(runRealGit(store, ["rev-parse", "refs/heads/main"])).toBe(
      res7.commit,
    );
    expect(res7.indexSyncError).toBeInstanceOf(GitError);
    expect(res7.indexSyncError?.code).toBe(GIT_ERROR_CODES.GIT_FAILED);
    expect(res7.indexSyncError?.reason).toBe(
      GIT_FAILURE_REASONS.INDEX_SYNC_FAILED,
    );

    // Clean index for next test
    runRealGit(store, ["reset", "--mixed", "HEAD"]);

    // 8. Blocker 3b: User stages distinct target bytes immediately after update-ref -> committed WITH indexSyncError and user staging preserved!
    const id8 = "01JF8ZQ3M4N5P6R7S8T9V0W1A8";
    const rel8 = `projects/alpha/${id8}.md`;
    const note8 = path.join(store, "projects", "alpha", `${id8}.md`);
    await fs.writeFile(note8, "Original committed bytes.\n", "utf8");
    let userStagedOid = "";
    installPostUpdateHook(() => {
      actualChildProcess.execFileSync(
        process.execPath,
        [
          "-e",
          `require("node:fs").writeFileSync(${JSON.stringify(note8)}, "User staged bytes!\\n")`,
        ],
        { windowsHide: true },
      );
      runRealGit(store, ["add", "--", rel8]);
      userStagedOid = runRealGit(store, ["ls-files", "--stage", "--", rel8]);
      actualChildProcess.execFileSync(
        process.execPath,
        [
          "-e",
          `require("node:fs").writeFileSync(${JSON.stringify(note8)}, "Original committed bytes.\\n")`,
        ],
        { windowsHide: true },
      );
    });
    const res8 = await git.commitSave(store, {
      filePath: note8,
      writer: "claude-code",
      id: id8,
      project: "alpha",
      status: "active",
    });
    expect(res8.status).toBe("committed");
    if (res8.status !== "committed") return;
    expect(res8.indexSyncError).toBeInstanceOf(GitError);
    expect(res8.indexSyncError?.reason).toBe(
      GIT_FAILURE_REASONS.INDEX_SYNC_FAILED,
    );
    expect(runRealGit(store, ["ls-files", "--stage", "--", rel8])).toBe(
      userStagedOid,
    );
  }, 20_000);
});
