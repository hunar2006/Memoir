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

  it("treats successful ref updates as committed on immediate plumbing successor or switch, verifies original ref on ambiguous errors, and reports indexSyncError on index publish rename failure", async () => {
    const actualChildProcess =
      await vi.importActual<typeof ChildProcessModule>("node:child_process");

    const runRealGit = (
      cwd: string,
      args: readonly string[],
      extraEnv: Record<string, string> = {},
      input?: string,
    ): string => {
      const res = actualChildProcess.execFileSync("git", [...args], {
        cwd,
        encoding: "utf8",
        input,
        stdio: [input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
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

    const advanceRefPlumbing = (cwd: string, refName: string, msg: string): string => {
      const parentOid = runRealGit(cwd, ["rev-parse", refName]);
      const treeOid = runRealGit(cwd, ["rev-parse", `${parentOid}^{tree}`]);
      const succOid = runRealGit(
        cwd,
        ["commit-tree", treeOid, "-p", parentOid],
        {},
        `${msg}\n`,
      );
      runRealGit(cwd, ["update-ref", refName, succOid, parentOid]);
      return succOid;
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

    // 1. Successor commit lands immediately after a SUCCESSFUL update-ref -> MUST return committed with our OID!
    const id1 = "01JF8ZQ3M4N5P6R7S8T9V0W1A1";
    const note1 = path.join(store, "projects", "alpha", `${id1}.md`);
    await fs.writeFile(note1, "Committed then successor.\n", "utf8");
    let successorSha = "";
    installPostUpdateHook(() => {
      successorSha = advanceRefPlumbing(store, "refs/heads/main", "successor");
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

    // 2. Plumbing symbolic-ref switch happens immediately after a SUCCESSFUL update-ref -> MUST return committed!
    const id2 = "01JF8ZQ3M4N5P6R7S8T9V0W1A2";
    const note2 = path.join(store, "projects", "alpha", `${id2}.md`);
    await fs.writeFile(note2, "Committed then switch.\n", "utf8");
    installPostUpdateHook(() => {
      runRealGit(store, ["symbolic-ref", "HEAD", "refs/heads/other"]);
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
    runRealGit(store, ["symbolic-ref", "HEAD", "refs/heads/main"]);
    runRealGit(store, ["reset", "--mixed", "HEAD"]);

    // 3. Ambiguous update-ref error + immediate symbolic-ref switch -> verify original ref -> committed!
    const id3 = "01JF8ZQ3M4N5P6R7S8T9V0W1A3";
    const note3 = path.join(store, "projects", "alpha", `${id3}.md`);
    await fs.writeFile(note3, "Timeout then switch.\n", "utf8");
    installPostUpdateHook(
      () => {
        runRealGit(store, ["symbolic-ref", "HEAD", "refs/heads/other"]);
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
    runRealGit(store, ["symbolic-ref", "HEAD", "refs/heads/main"]);
    runRealGit(store, ["reset", "--mixed", "HEAD"]);

    // 4. Ambiguous update-ref error + immediate plumbing successor -> verify ancestor -> committed + INDEX_SYNC_FAILED!
    const id4 = "01JF8ZQ3M4N5P6R7S8T9V0W1A4";
    const note4 = path.join(store, "projects", "alpha", `${id4}.md`);
    await fs.writeFile(note4, "Timeout then successor.\n", "utf8");
    installPostUpdateHook(
      () => {
        advanceRefPlumbing(store, "refs/heads/main", "successor2");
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
    expect(res4.indexSyncError?.reason).toBe(
      GIT_FAILURE_REASONS.INDEX_SYNC_FAILED,
    );
    runRealGit(store, ["reset", "--mixed", "HEAD"]);

    // 5. Ambiguous update-ref error on detached HEAD + immediate symbolic-ref switch -> OUTCOME_INDETERMINATE!
    runRealGit(store, ["checkout", "--detach", "HEAD"]);
    const id5 = "01JF8ZQ3M4N5P6R7S8T9V0W1A5";
    const note5 = path.join(store, "projects", "alpha", `${id5}.md`);
    await fs.writeFile(note5, "Detached timeout then switch.\n", "utf8");
    installPostUpdateHook(
      () => {
        runRealGit(store, ["symbolic-ref", "HEAD", "refs/heads/other"]);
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
    runRealGit(store, ["symbolic-ref", "HEAD", "refs/heads/main"]);
    runRealGit(store, ["reset", "--mixed", "HEAD"]);

    // 6. Ambiguous update-ref timeout where ref did not move -> still OUTCOME_INDETERMINATE!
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

    // 7a. Transient EPERM/EBUSY on .git/index.lock -> .git/index rename succeeds via retry without fallback.
    const id7a = "01JF8ZQ3M4N5P6R7S8T9V0W1A8";
    const note7aRel = `projects/alpha/${id7a}.md`;
    const note7a = path.join(store, "projects", "alpha", `${id7a}.md`);
    await fs.writeFile(note7a, "Transient rename retry.\n", "utf8");
    let realIndexFallbackCalls7a = 0;
    execFileMock.mockImplementation(
      (
        file: string,
        args: readonly string[],
        execOpts: ChildProcessModule.ExecFileOptionsWithStringEncoding,
        callback: ExecCallback,
      ) => {
        if (
          args.includes("update-index") &&
          execOpts.env?.GIT_INDEX_FILE === undefined
        ) {
          realIndexFallbackCalls7a += 1;
        }
        return actualChildProcess.execFile(file, args, execOpts, callback);
      },
    );
    const origRename = fs.rename.bind(fs);
    let renameFail7a = 0;
    const renameSpy7a = vi
      .spyOn(fs, "rename")
      .mockImplementation(async (fromPath, toPath) => {
        if (renameFail7a < 2) {
          renameFail7a += 1;
          const code = renameFail7a === 1 ? "EPERM" : "EBUSY";
          throw Object.assign(new Error(code), { code });
        }
        return origRename(fromPath, toPath);
      });
    let res7a: Awaited<ReturnType<typeof git.commitSave>>;
    try {
      res7a = await git.commitSave(store, {
        filePath: note7a,
        writer: "claude-code",
        id: id7a,
        project: "alpha",
        status: "active",
      });
    } finally {
      renameSpy7a.mockRestore();
    }
    expect(res7a.status).toBe("committed");
    if (res7a.status !== "committed") return;
    expect(res7a.indexSyncError).toBeUndefined();
    expect(realIndexFallbackCalls7a).toBe(0);
    expect(
      runRealGit(store, ["ls-files", "--stage", "--", note7aRel]),
    ).toContain(`\t${note7aRel}`);
    await expect(
      fs.access(path.join(store, ".git", "index.lock")),
    ).rejects.toThrow();

    // 7b. Exhausted EPERM rename retries fall back to releasing lock + `git update-index --add --cacheinfo` on the real index, preserving unrelated staging.
    const unrelatedFallback = path.join(store, "fallback-unrelated.txt");
    await fs.writeFile(unrelatedFallback, "staged before fallback\n", "utf8");
    runRealGit(store, ["add", "--", "fallback-unrelated.txt"]);
    const id7b = "01JF8ZQ3M4N5P6R7S8T9V0W1A9";
    const note7bRel = `projects/alpha/${id7b}.md`;
    const note7b = path.join(store, "projects", "alpha", `${id7b}.md`);
    await fs.writeFile(note7b, "Persistent EPERM fallback sync.\n", "utf8");
    let realIndexFallbackCalls7b = 0;
    execFileMock.mockImplementation(
      (
        file: string,
        args: readonly string[],
        execOpts: ChildProcessModule.ExecFileOptionsWithStringEncoding,
        callback: ExecCallback,
      ) => {
        if (
          args.includes("update-index") &&
          args.includes("--cacheinfo") &&
          execOpts.env?.GIT_INDEX_FILE === undefined
        ) {
          realIndexFallbackCalls7b += 1;
        }
        return actualChildProcess.execFile(file, args, execOpts, callback);
      },
    );
    const renameSpy7b = vi
      .spyOn(fs, "rename")
      .mockRejectedValue(Object.assign(new Error("EPERM"), { code: "EPERM" }));
    let res7b: Awaited<ReturnType<typeof git.commitSave>>;
    try {
      res7b = await git.commitSave(store, {
        filePath: note7b,
        writer: "claude-code",
        id: id7b,
        project: "alpha",
        status: "active",
      });
    } finally {
      renameSpy7b.mockRestore();
    }
    expect(res7b.status).toBe("committed");
    if (res7b.status !== "committed") return;
    expect(res7b.indexSyncError).toBeUndefined();
    expect(realIndexFallbackCalls7b).toBe(1);
    expect(runRealGit(store, ["rev-parse", "refs/heads/main"])).toBe(
      res7b.commit,
    );
    expect(
      runRealGit(store, ["ls-files", "--stage", "--", note7bRel]),
    ).toContain(`\t${note7bRel}`);
    expect(
      runRealGit(store, ["ls-files", "--stage", "--", "fallback-unrelated.txt"]),
    ).toContain("\tfallback-unrelated.txt");
    await expect(
      fs.access(path.join(store, ".git", "index.lock")),
    ).rejects.toThrow();
    runRealGit(store, ["reset", "--mixed", "HEAD"]);
    await fs.rm(unrelatedFallback, { force: true });

    // 7c. Rename failure AND fallback real-index update-index failure after a successful update-ref -> committed WITH INDEX_SYNC_FAILED and lock cleaned up!
    const id7 = "01JF8ZQ3M4N5P6R7S8T9V0W1A7";
    const note7 = path.join(store, "projects", "alpha", `${id7}.md`);
    await fs.writeFile(note7, "Rename failure after update-ref.\n", "utf8");
    execFileMock.mockImplementation(
      (
        file: string,
        args: readonly string[],
        execOpts: ChildProcessModule.ExecFileOptionsWithStringEncoding,
        callback: ExecCallback,
      ) => {
        if (
          args.includes("update-index") &&
          execOpts.env?.GIT_INDEX_FILE === undefined
        ) {
          queueMicrotask(() => {
            callback(
              Object.assign(new Error("fallback update-index failed"), {
                code: 128,
              }),
              "",
              "fatal: unable to write new_index file",
            );
          });
          return {} as never;
        }
        return actualChildProcess.execFile(file, args, execOpts, callback);
      },
    );
    const renameSpy = vi
      .spyOn(fs, "rename")
      .mockRejectedValueOnce(Object.assign(new Error("EIO"), { code: "EIO" }));
    let res7: Awaited<ReturnType<typeof git.commitSave>>;
    try {
      res7 = await git.commitSave(store, {
        filePath: note7,
        writer: "claude-code",
        id: id7,
        project: "alpha",
        status: "active",
      });
    } finally {
      renameSpy.mockRestore();
    }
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
    await expect(
      fs.access(path.join(store, ".git", "index.lock")),
    ).rejects.toThrow();
  }, 30_000);

  it("refuses concurrent git switch while index.lock is held so detached save cannot undo a checkout", async () => {
    const actualChildProcess =
      await vi.importActual<typeof ChildProcessModule>("node:child_process");

    const tryRealGit = (
      cwd: string,
      args: readonly string[],
    ): { readonly ok: boolean; readonly stdout: string; readonly stderr: string } => {
      try {
        const stdout = actualChildProcess.execFileSync("git", [...args], {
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
          },
        });
        return { ok: true, stdout: stdout.trim(), stderr: "" };
      } catch (err) {
        const e = err as { stdout?: string | Buffer; stderr?: string | Buffer };
        return {
          ok: false,
          stdout: String(e.stdout ?? "").trim(),
          stderr: String(e.stderr ?? "").trim(),
        };
      }
    };

    const store = await fs.mkdtemp(
      path.join(os.tmpdir(), "memoir-git-blocker1-switch-"),
    );
    tempDirs.push(store);

    expect(
      tryRealGit(store, ["-c", "init.defaultBranch=main", "init", "--template="])
        .ok,
    ).toBe(true);
    await fs.mkdir(path.join(store, "projects", "alpha"), { recursive: true });
    await fs.writeFile(path.join(store, "seed.txt"), "seed\n", "utf8");
    expect(tryRealGit(store, ["add", "--", "seed.txt"]).ok).toBe(true);
    expect(
      tryRealGit(store, ["commit", "--no-verify", "-m", "seed"]).ok,
    ).toBe(true);
    const seedSha = tryRealGit(store, ["rev-parse", "HEAD"]).stdout;
    expect(tryRealGit(store, ["branch", "other", seedSha]).ok).toBe(true);
    expect(tryRealGit(store, ["checkout", "--detach", seedSha]).ok).toBe(true);

    const noteId = "01JF8ZQ3M4N5P6R7S8T9V0W1B1";
    const notePath = path.join(store, "projects", "alpha", `${noteId}.md`);
    await fs.writeFile(notePath, "Detached note under lock.\n", "utf8");

    let switchDuringBeforeCommit:
      | { readonly ok: boolean; readonly stderr: string }
      | undefined;
    let switchBeforeUpdateRef:
      | { readonly ok: boolean; readonly stderr: string }
      | undefined;

    execFileMock.mockImplementation(
      (
        file: string,
        args: readonly string[],
        execOpts: ChildProcessModule.ExecFileOptionsWithStringEncoding,
        callback: ExecCallback,
      ) => {
        if (args.includes("update-ref") && switchBeforeUpdateRef === undefined) {
          switchBeforeUpdateRef = tryRealGit(store, ["switch", "other"]);
        }
        return actualChildProcess.execFile(file, args, execOpts, callback);
      },
    );

    const git = createStoreGit({ processState: createGitProcessState() });
    const res = await git.commitSave(store, {
      filePath: notePath,
      writer: "claude-code",
      id: noteId,
      project: "alpha",
      status: "active",
      beforeCommit: () => {
        switchDuringBeforeCommit = tryRealGit(store, ["switch", "other"]);
      },
    });

    expect(switchDuringBeforeCommit?.ok).toBe(false);
    expect(switchDuringBeforeCommit?.stderr).toContain("index.lock");
    expect(switchBeforeUpdateRef?.ok).toBe(false);
    expect(switchBeforeUpdateRef?.stderr).toContain("index.lock");

    expect(res.status).toBe("committed");
    if (res.status !== "committed") return;
    expect(res.indexSyncError).toBeUndefined();
    expect(tryRealGit(store, ["symbolic-ref", "--quiet", "HEAD"]).ok).toBe(
      false,
    );
    expect(tryRealGit(store, ["rev-parse", "HEAD"]).stdout).toBe(res.commit);
    expect(tryRealGit(store, ["rev-parse", "refs/heads/other"]).stdout).toBe(
      seedSha,
    );
    await expect(
      fs.access(path.join(store, ".git", "index.lock")),
    ).rejects.toThrow();
  }, 15_000);

  it("refuses concurrent plain git commit while index.lock is held so the new note cannot be deleted by a successor commit", async () => {
    const actualChildProcess =
      await vi.importActual<typeof ChildProcessModule>("node:child_process");

    const tryRealGit = (
      cwd: string,
      args: readonly string[],
    ): { readonly ok: boolean; readonly stdout: string; readonly stderr: string } => {
      try {
        const stdout = actualChildProcess.execFileSync("git", [...args], {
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
          },
        });
        return { ok: true, stdout: stdout.trim(), stderr: "" };
      } catch (err) {
        const e = err as { stdout?: string | Buffer; stderr?: string | Buffer };
        return {
          ok: false,
          stdout: String(e.stdout ?? "").trim(),
          stderr: String(e.stderr ?? "").trim(),
        };
      }
    };

    const store = await fs.mkdtemp(
      path.join(os.tmpdir(), "memoir-git-blocker3-commit-"),
    );
    tempDirs.push(store);

    expect(
      tryRealGit(store, ["-c", "init.defaultBranch=main", "init", "--template="])
        .ok,
    ).toBe(true);
    await fs.mkdir(path.join(store, "projects", "alpha"), { recursive: true });
    await fs.writeFile(path.join(store, "seed.txt"), "seed\n", "utf8");
    expect(tryRealGit(store, ["add", "--", "seed.txt"]).ok).toBe(true);
    expect(
      tryRealGit(store, ["commit", "--no-verify", "-m", "seed"]).ok,
    ).toBe(true);

    // Stage an unrelated file before Memoir's save.
    await fs.writeFile(path.join(store, "unrelated.txt"), "unrelated\n", "utf8");
    expect(tryRealGit(store, ["add", "--", "unrelated.txt"]).ok).toBe(true);

    const noteId = "01JF8ZQ3M4N5P6R7S8T9V0W1B3";
    const noteRel = `projects/alpha/${noteId}.md`;
    const notePath = path.join(store, "projects", "alpha", `${noteId}.md`);
    await fs.writeFile(notePath, "Protected note under lock.\n", "utf8");

    let commitDuringBeforeCommit:
      | { readonly ok: boolean; readonly stderr: string }
      | undefined;
    let commitAfterUpdateRef:
      | { readonly ok: boolean; readonly stderr: string }
      | undefined;

    execFileMock.mockImplementation(
      (
        file: string,
        args: readonly string[],
        execOpts: ChildProcessModule.ExecFileOptionsWithStringEncoding,
        callback: ExecCallback,
      ) => {
        const isUpdateRef = args.includes("update-ref");
        return actualChildProcess.execFile(
          file,
          args,
          execOpts,
          (err, stdout, stderr) => {
            if (
              isUpdateRef &&
              err === null &&
              commitAfterUpdateRef === undefined
            ) {
              commitAfterUpdateRef = tryRealGit(store, [
                "commit",
                "--no-verify",
                "-m",
                "concurrent unrelated commit",
              ]);
            }
            callback(err, stdout, stderr);
          },
        );
      },
    );

    const git = createStoreGit({ processState: createGitProcessState() });
    const res = await git.commitSave(store, {
      filePath: notePath,
      writer: "claude-code",
      id: noteId,
      project: "alpha",
      status: "active",
      beforeCommit: () => {
        commitDuringBeforeCommit = tryRealGit(store, [
          "commit",
          "--no-verify",
          "-m",
          "concurrent beforeCommit commit",
        ]);
      },
    });

    expect(commitDuringBeforeCommit?.ok).toBe(false);
    expect(commitDuringBeforeCommit?.stderr).toContain("index.lock");
    expect(commitAfterUpdateRef?.ok).toBe(false);
    expect(commitAfterUpdateRef?.stderr).toContain("index.lock");

    expect(res.status).toBe("committed");
    if (res.status !== "committed") return;
    expect(res.indexSyncError).toBeUndefined();
    expect(tryRealGit(store, ["rev-parse", "refs/heads/main"]).stdout).toBe(
      res.commit,
    );

    // After Memoir releases the lock, committing unrelated.txt must NOT record deletion of the new note.
    const followUp = tryRealGit(store, [
      "commit",
      "--no-verify",
      "-m",
      "commit unrelated after save",
    ]);
    expect(followUp.ok).toBe(true);
    const followUpDiff = tryRealGit(store, [
      "diff-tree",
      "--no-commit-id",
      "--name-status",
      "-r",
      "HEAD",
    ]).stdout;
    expect(followUpDiff).toBe("A\tunrelated.txt");
    expect(
      tryRealGit(store, ["ls-tree", "-r", "--name-only", "HEAD"]).stdout,
    ).toContain(noteRel);
  }, 15_000);

  it("verifies HEAD and target index entries in the rename-failure fallback gap against concurrent git commit and newer git add", async () => {
    const actualChildProcess =
      await vi.importActual<typeof ChildProcessModule>("node:child_process");

    const tryRealGit = (
      cwd: string,
      args: readonly string[],
    ): { readonly ok: boolean; readonly stdout: string; readonly stderr: string } => {
      try {
        const stdout = actualChildProcess.execFileSync("git", [...args], {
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
          },
        });
        return { ok: true, stdout: stdout.trim(), stderr: "" };
      } catch (err) {
        const e = err as { stdout?: string | Buffer; stderr?: string | Buffer };
        return {
          ok: false,
          stdout: String(e.stdout ?? "").trim(),
          stderr: String(e.stderr ?? "").trim(),
        };
      }
    };

    const store = await fs.mkdtemp(
      path.join(os.tmpdir(), "memoir-git-fallback-gap-"),
    );
    tempDirs.push(store);

    expect(
      tryRealGit(store, ["-c", "init.defaultBranch=main", "init", "--template="])
        .ok,
    ).toBe(true);
    await fs.mkdir(path.join(store, "projects", "alpha"), { recursive: true });
    await fs.writeFile(path.join(store, "seed.txt"), "seed\n", "utf8");
    expect(tryRealGit(store, ["add", "--", "seed.txt"]).ok).toBe(true);
    expect(
      tryRealGit(store, ["commit", "--no-verify", "-m", "seed"]).ok,
    ).toBe(true);

    const indexLockPath = path.resolve(store, ".git", "index.lock");
    const origRm = fs.rm.bind(fs);
    const git = createStoreGit({ processState: createGitProcessState() });

    // Scenario 1: Concurrent `git commit` lands in the gap right after .git/index.lock is released.
    await fs.writeFile(path.join(store, "unrelated.txt"), "unrelated\n", "utf8");
    expect(tryRealGit(store, ["add", "--", "unrelated.txt"]).ok).toBe(true);

    const id1 = "01JF8ZQ3M4N5P6R7S8T9V0W1G1";
    const note1Path = path.join(store, "projects", "alpha", `${id1}.md`);
    await fs.writeFile(note1Path, "Note committed before gap commit.\n", "utf8");

    let realIndexUpdateCalls1 = 0;
    execFileMock.mockImplementation(
      (
        file: string,
        args: readonly string[],
        execOpts: ChildProcessModule.ExecFileOptionsWithStringEncoding,
        callback: ExecCallback,
      ) => {
        if (
          args.includes("update-index") &&
          execOpts.env?.GIT_INDEX_FILE === undefined
        ) {
          realIndexUpdateCalls1 += 1;
        }
        return actualChildProcess.execFile(file, args, execOpts, callback);
      },
    );

    let gapCommitResult:
      | { readonly ok: boolean; readonly stdout: string; readonly stderr: string }
      | undefined;
    const renameSpy1 = vi
      .spyOn(fs, "rename")
      .mockRejectedValueOnce(Object.assign(new Error("EIO"), { code: "EIO" }));
    const rmSpy1 = vi.spyOn(fs, "rm").mockImplementation(async (target, opts) => {
      await origRm(target, opts);
      if (
        gapCommitResult === undefined &&
        path.resolve(String(target)) === indexLockPath
      ) {
        gapCommitResult = tryRealGit(store, [
          "commit",
          "--no-verify",
          "-m",
          "concurrent commit in fallback gap",
        ]);
      }
    });

    let res1: Awaited<ReturnType<typeof git.commitSave>>;
    try {
      res1 = await git.commitSave(store, {
        filePath: note1Path,
        writer: "claude-code",
        id: id1,
        project: "alpha",
        status: "active",
      });
    } finally {
      rmSpy1.mockRestore();
      renameSpy1.mockRestore();
    }

    expect(gapCommitResult?.ok).toBe(true);
    expect(res1.status).toBe("committed");
    if (res1.status !== "committed") return;
    expect(realIndexUpdateCalls1).toBe(0);
    expect(res1.indexSyncError).toBeInstanceOf(GitError);
    expect(res1.indexSyncError?.code).toBe(GIT_ERROR_CODES.GIT_FAILED);
    expect(res1.indexSyncError?.reason).toBe(
      GIT_FAILURE_REASONS.INDEX_SYNC_FAILED,
    );
    expect(tryRealGit(store, ["rev-parse", "refs/heads/main"]).stdout).not.toBe(
      res1.commit,
    );
    await expect(fs.access(indexLockPath)).rejects.toThrow();

    // Scenario 2: Newer `git add` stages updated content for the target path in the gap right after .git/index.lock is released.
    const id2 = "01JF8ZQ3M4N5P6R7S8T9V0W1G2";
    const note2Rel = `projects/alpha/${id2}.md`;
    const note2Path = path.join(store, "projects", "alpha", `${id2}.md`);
    await fs.writeFile(note2Path, "Older v1 body.\n", "utf8");

    let realIndexUpdateCalls2 = 0;
    execFileMock.mockImplementation(
      (
        file: string,
        args: readonly string[],
        execOpts: ChildProcessModule.ExecFileOptionsWithStringEncoding,
        callback: ExecCallback,
      ) => {
        if (
          args.includes("update-index") &&
          execOpts.env?.GIT_INDEX_FILE === undefined
        ) {
          realIndexUpdateCalls2 += 1;
        }
        return actualChildProcess.execFile(file, args, execOpts, callback);
      },
    );

    let gapAddFired = false;
    let newerStagedLine = "";
    const renameSpy2 = vi
      .spyOn(fs, "rename")
      .mockRejectedValueOnce(Object.assign(new Error("EIO"), { code: "EIO" }));
    const rmSpy2 = vi.spyOn(fs, "rm").mockImplementation(async (target, opts) => {
      await origRm(target, opts);
      if (!gapAddFired && path.resolve(String(target)) === indexLockPath) {
        gapAddFired = true;
        await fs.writeFile(note2Path, "Newer v2 staged in gap.\n", "utf8");
        expect(tryRealGit(store, ["add", "--", note2Rel]).ok).toBe(true);
        newerStagedLine = tryRealGit(store, [
          "ls-files",
          "--stage",
          "--",
          note2Rel,
        ]).stdout;
      }
    });

    let res2: Awaited<ReturnType<typeof git.commitSave>>;
    try {
      res2 = await git.commitSave(store, {
        filePath: note2Path,
        writer: "claude-code",
        id: id2,
        project: "alpha",
        status: "active",
      });
    } finally {
      rmSpy2.mockRestore();
      renameSpy2.mockRestore();
    }

    expect(gapAddFired).toBe(true);
    expect(newerStagedLine).toContain(`\t${note2Rel}`);
    expect(res2.status).toBe("committed");
    if (res2.status !== "committed") return;
    expect(realIndexUpdateCalls2).toBe(0);
    expect(res2.indexSyncError).toBeInstanceOf(GitError);
    expect(res2.indexSyncError?.code).toBe(GIT_ERROR_CODES.GIT_FAILED);
    expect(res2.indexSyncError?.reason).toBe(
      GIT_FAILURE_REASONS.INDEX_SYNC_FAILED,
    );
    // The newer v2 staged blob MUST NOT have been overwritten by the fallback.
    expect(
      tryRealGit(store, ["ls-files", "--stage", "--", note2Rel]).stdout,
    ).toBe(newerStagedLine);
    expect(
      tryRealGit(store, ["show", `:${note2Rel}`]).stdout,
    ).toBe("Newer v2 staged in gap.");
    await expect(fs.access(indexLockPath)).rejects.toThrow();

    // Scenario 3: Post-check catches a newer `git add` that arrives immediately after fallback `update-index` finishes.
    expect(tryRealGit(store, ["reset", "--mixed", "HEAD"]).ok).toBe(true);
    const id3 = "01JF8ZQ3M4N5P6R7S8T9V0W1G3";
    const note3Rel = `projects/alpha/${id3}.md`;
    const note3Path = path.join(store, "projects", "alpha", `${id3}.md`);
    await fs.writeFile(note3Path, "Committed v1 before post-check race.\n", "utf8");

    let postRaceFired = false;
    let postRaceStagedLine = "";
    execFileMock.mockImplementation(
      (
        file: string,
        args: readonly string[],
        execOpts: ChildProcessModule.ExecFileOptionsWithStringEncoding,
        callback: ExecCallback,
      ) => {
        const isRealFallbackUpdate =
          args.includes("update-index") &&
          args.includes("--cacheinfo") &&
          execOpts.env?.GIT_INDEX_FILE === undefined;
        return actualChildProcess.execFile(
          file,
          args,
          execOpts,
          (err, stdout, stderr) => {
            if (isRealFallbackUpdate && err === null && !postRaceFired) {
              postRaceFired = true;
              void fs
                .writeFile(note3Path, "Newer v3 after update-index.\n", "utf8")
                .then(() => {
                  expect(tryRealGit(store, ["add", "--", note3Rel]).ok).toBe(
                    true,
                  );
                  postRaceStagedLine = tryRealGit(store, [
                    "ls-files",
                    "--stage",
                    "--",
                    note3Rel,
                  ]).stdout;
                  callback(err, stdout, stderr);
                });
              return;
            }
            callback(err, stdout, stderr);
          },
        );
      },
    );

    const renameSpy3 = vi
      .spyOn(fs, "rename")
      .mockRejectedValueOnce(Object.assign(new Error("EIO"), { code: "EIO" }));
    let res3: Awaited<ReturnType<typeof git.commitSave>>;
    try {
      res3 = await git.commitSave(store, {
        filePath: note3Path,
        writer: "claude-code",
        id: id3,
        project: "alpha",
        status: "active",
      });
    } finally {
      renameSpy3.mockRestore();
    }

    expect(postRaceFired).toBe(true);
    expect(res3.status).toBe("committed");
    if (res3.status !== "committed") return;
    expect(res3.indexSyncError).toBeInstanceOf(GitError);
    expect(res3.indexSyncError?.code).toBe(GIT_ERROR_CODES.GIT_FAILED);
    expect(res3.indexSyncError?.reason).toBe(
      GIT_FAILURE_REASONS.INDEX_SYNC_FAILED,
    );
    expect(
      tryRealGit(store, ["ls-files", "--stage", "--", note3Rel]).stdout,
    ).toBe(postRaceStagedLine);
    await expect(fs.access(indexLockPath)).rejects.toThrow();
  }, 20_000);
});
