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
  createStoreGit,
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
  });

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 50,
      });
    }
  });

  it("probes git --version once per instance via execFile without shell and caches concurrent calls", async () => {
    mockExecFileCallback(() => ({ stdout: "git version 2.50.0\n" }));

    const git = createStoreGit();
    const [r1, r2, r3] = await Promise.all([
      git.probe(),
      git.probe(),
      git.probe(),
    ]);
    const r4 = await git.probe();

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

  it("does not consume GIT_UNAVAILABLE warning on startup probe and emits it once across save/hold calls", async () => {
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
    const git = createStoreGit({ stderr: (line) => stderrLines.push(line) });

    expect(await git.probe()).toEqual({ available: false });
    expect(await git.probe()).toEqual({ available: false });
    expect(stderrLines).toEqual([]);
    expect(execFileMock).toHaveBeenCalledTimes(1);

    const first = await git.commitSave(store, {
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

    const second = await git.commitSave(store, {
      filePath: notePath,
      writer: "claude-code",
      id: VALID_ID,
      project: "alpha",
      status: "active",
    });
    expect(second).toEqual({ status: "unavailable" });
    expect("warning" in second).toBe(false);
    expect(stderrLines).toEqual([GIT_UNAVAILABLE_STDERR_LINE]);

    const third = await git.commitHold(store, {
      filePath: notePath,
      writer: "cursor",
      id: VALID_ID,
      project: "alpha",
      flags: ["approval-bypass"],
    });
    expect(third).toEqual({ status: "unavailable" });
    expect(stderrLines).toEqual([GIT_UNAVAILABLE_STDERR_LINE]);

    // Still only a single git --version probe for the whole instance lifetime.
    expect(execFileMock).toHaveBeenCalledTimes(1);

    // A fresh instance has independent state without process restarts.
    const freshStderr: string[] = [];
    const freshGit = createStoreGit({
      stderr: (line) => freshStderr.push(line),
    });
    const freshFirst = await freshGit.commitSave(store, {
      filePath: notePath,
      writer: "claude-code",
      id: VALID_ID,
      project: "alpha",
      status: "active",
    });
    expect(freshFirst).toEqual({
      status: "unavailable",
      warning: GIT_UNAVAILABLE_WARNING,
    });
    expect(freshStderr).toEqual([GIT_UNAVAILABLE_STDERR_LINE]);
    expect(execFileMock).toHaveBeenCalledTimes(2);
  });

  it("treats non-ENOENT probe errors as GIT_FAILED rather than unavailable", async () => {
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
    const git = createStoreGit({ stderr: (line) => stderrLines.push(line) });

    const result = await git.commitSave(store, {
      filePath: notePath,
      writer: "claude-code",
      id: VALID_ID,
      project: "alpha",
      status: "active",
    });

    expect(result.status).toBe("failed");
    expect(stderrLines).toEqual([]);
    if (result.status === "failed") {
      expect(result.error).toBeInstanceOf(GitError);
      expect(result.error.code).toBe(GIT_ERROR_CODES.GIT_FAILED);
      expect(result.error.exitCode).toBe(128);
      expect(result.error.message).not.toContain(marker);
      expect(String(result.error)).not.toContain(marker);
      expect(JSON.stringify(result.error)).not.toContain(marker);
      expect(
        util.inspect(result.error, { showHidden: true, depth: null }),
      ).not.toContain(marker);
      expect("cause" in result.error).toBe(false);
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
});
