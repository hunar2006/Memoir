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
        if (
          updateRefSeen &&
          args.includes("rev-parse") &&
          args.includes("HEAD")
        ) {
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
});
