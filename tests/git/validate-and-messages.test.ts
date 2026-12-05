import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import util from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  DETECTOR_FLAG_PATTERN,
  GIT_ERROR_CODES,
  GIT_FAILURE_REASONS,
  GitError,
  formatAdoptCommitMessage,
  formatApproveCommitMessage,
  formatAuthorIdentity,
  formatCatchupCommitMessage,
  formatDeleteCommitMessage,
  formatHoldCommitMessage,
  formatImportCommitMessage,
  formatRejectCommitMessage,
  formatSaveCommitMessage,
  inspectStoreFilePath,
  isReservedWriter,
  isValidDetectorFlag,
  isValidImporterId,
  resolveStoreFilePath,
} from "../../src/git/index.js";
import {
  buildHermeticGitArgs,
  buildHermeticGitEnv,
} from "../../src/git/runner.js";
import { generateId } from "../../src/store/index.js";

const VALID_ID = "01JF8ZQ3M4N5P6R7S8T9V0W1X2";

function assertNoMarkerInError(error: unknown, marker: string): void {
  expect(error).toBeInstanceOf(GitError);
  const gitError = error as GitError;
  expect(gitError.message).not.toContain(marker);
  expect(String(gitError)).not.toContain(marker);
  expect(JSON.stringify(gitError)).not.toContain(marker);
  expect(
    util.inspect(gitError, { showHidden: true, depth: null }),
  ).not.toContain(marker);
  expect("cause" in gitError).toBe(false);
}

describe("git metadata validators and message formatting", () => {
  it("validates detector flags strictly at the git boundary", () => {
    expect(DETECTOR_FLAG_PATTERN.test("approval-bypass")).toBe(true);
    expect(isValidDetectorFlag("hidden_unicode")).toBe(true);
    expect(isValidDetectorFlag("secret:aws-access-key-id")).toBe(true);
    expect(isValidDetectorFlag("secret:base64:openai")).toBe(true);
    expect(isValidDetectorFlag("a")).toBe(true);

    const invalidFlags = [
      "",
      "-option",
      "--all",
      "flag, extra",
      "flag\nwriter: fake",
      "flag\rwriter: fake",
      "flag\u0000null",
      "FlagUpper",
      "flag with spaces",
      "flag-",
      "flag:",
      "a".repeat(65),
    ];
    for (const bad of invalidFlags) {
      expect(isValidDetectorFlag(bad), `flag=${JSON.stringify(bad)}`).toBe(
        false,
      );
    }
  });

  it("identifies reserved writers and valid importer ids", () => {
    expect(isReservedWriter("external")).toBe(true);
    expect(isReservedWriter("user")).toBe(true);
    expect(isReservedWriter("import-chatgpt")).toBe(true);
    expect(isReservedWriter("import-claude")).toBe(true);
    expect(isReservedWriter("claude-code")).toBe(false);

    expect(isValidImporterId("import-chatgpt")).toBe(true);
    expect(isValidImporterId("import-claude")).toBe(true);
    expect(isValidImporterId("claude-code")).toBe(false);
    expect(isValidImporterId("-import")).toBe(false);
  });

  it("formats author identity using @memoir.invalid", () => {
    expect(formatAuthorIdentity("claude-code")).toEqual({
      name: "claude-code",
      email: "claude-code@memoir.invalid",
    });
    expect(formatAuthorIdentity("external", { allowReserved: true })).toEqual({
      name: "external",
      email: "external@memoir.invalid",
    });
    expect(() => formatAuthorIdentity("external")).toThrow(GitError);
    expect(() => formatAuthorIdentity("user")).toThrow(GitError);
  });

  it("formats exact save commit messages for active and flagged memories", () => {
    expect(
      formatSaveCommitMessage({
        writer: "claude-code",
        id: VALID_ID,
        project: "palizade",
        status: "active",
      }),
    ).toBe(
      [
        `save(claude-code): ${VALID_ID} to palizade [active]`,
        "",
        "writer: claude-code",
        "project: palizade",
        "status: active",
        "flags: none",
      ].join("\n"),
    );

    expect(
      formatSaveCommitMessage({
        writer: "cursor",
        id: VALID_ID,
        project: "global",
        status: "flagged",
        flags: ["approval-bypass", "hidden_unicode"],
      }),
    ).toBe(
      [
        `save(cursor): ${VALID_ID} to global [flagged]`,
        "",
        "writer: cursor",
        "project: global",
        "status: flagged",
        "flags: approval-bypass, hidden_unicode",
      ].join("\n"),
    );
  });

  it("rejects active save with non-empty flags or review status", () => {
    expect(() =>
      formatSaveCommitMessage({
        writer: "claude-code",
        id: VALID_ID,
        project: "palizade",
        status: "active",
        flags: ["approval-bypass"],
      }),
    ).toThrow(GitError);

    expect(() =>
      formatSaveCommitMessage({
        writer: "claude-code",
        id: VALID_ID,
        project: "palizade",
        status: "review" as "active",
      }),
    ).toThrow(GitError);
  });

  it("formats exact hold, import, adopt, catchup, and approve messages", () => {
    expect(
      formatHoldCommitMessage({
        writer: "codex",
        id: VALID_ID,
        project: "memoir",
        flags: ["dangerous-shell", "tool-control"],
      }),
    ).toBe(
      [
        `hold(codex): ${VALID_ID} to review [review]`,
        "",
        "writer: codex",
        "project: memoir",
        "status: review",
        "flags: dangerous-shell, tool-control",
      ].join("\n"),
    );

    expect(
      formatImportCommitMessage({
        importerId: "import-chatgpt",
        project: "palizade",
        counts: { active: 3, flagged: 1, review: 2, refused: 4 },
      }),
    ).toBe(
      [
        "import(import-chatgpt): 6 memories to palizade",
        "",
        "active: 3",
        "flagged: 1",
        "review: 2",
        "refused: 4",
      ].join("\n"),
    );

    expect(
      formatAdoptCommitMessage({
        id: VALID_ID,
        project: "memoir",
        status: "flagged",
      }),
    ).toBe(`adopt(external): ${VALID_ID} in memoir [flagged]`);

    expect(
      formatCatchupCommitMessage({
        writer: "claude-desktop",
        count: 3,
      }),
    ).toBe("catchup(claude-desktop): 3 memories saved without history");

    expect(
      formatApproveCommitMessage({
        id: VALID_ID,
        project: "palizade",
      }),
    ).toBe(`approve(user): ${VALID_ID} to palizade [flagged]`);
    expect(formatRejectCommitMessage(VALID_ID)).toBe(
      `reject(user): ${VALID_ID}`,
    );
    expect(
      formatDeleteCommitMessage({ id: VALID_ID, project: "palizade" }),
    ).toBe(`delete(user): ${VALID_ID} from palizade`);
    expect(() => formatRejectCommitMessage("--all")).toThrow();
    expect(() =>
      formatDeleteCommitMessage({ id: VALID_ID, project: "a\nb" }),
    ).toThrow();
  });

  it("rejects option-like values, CR, LF, NUL, and control chars without echoing them", () => {
    const marker = "SECRET_MARKER_9911";
    const badInputs: Array<() => unknown> = [
      () =>
        formatSaveCommitMessage({
          writer: `--author=${marker}`,
          id: VALID_ID,
          project: "palizade",
          status: "active",
        }),
      () =>
        formatSaveCommitMessage({
          writer: `claude\nwriter: ${marker}`,
          id: VALID_ID,
          project: "palizade",
          status: "active",
        }),
      () =>
        formatSaveCommitMessage({
          writer: "claude-code",
          id: `${VALID_ID}\r${marker}`,
          project: "palizade",
          status: "active",
        }),
      () =>
        formatSaveCommitMessage({
          writer: "claude-code",
          id: VALID_ID,
          project: `con`,
          status: "active",
        }),
      () =>
        formatSaveCommitMessage({
          writer: "claude-code",
          id: VALID_ID,
          project: `-flag-${marker}`,
          status: "active",
        }),
      () =>
        formatSaveCommitMessage({
          writer: "claude-code",
          id: VALID_ID,
          project: "palizade",
          status: "flagged",
          flags: [`approval-bypass\n${marker}`],
        }),
      () =>
        formatSaveCommitMessage({
          writer: "claude-code",
          id: VALID_ID,
          project: "palizade",
          status: "flagged",
          flags: [`--${marker}`],
        }),
      () =>
        formatSaveCommitMessage({
          writer: "claude-code",
          id: VALID_ID,
          project: "palizade",
          status: "flagged",
          flags: [`flag\u0000${marker}`],
        }),
      () =>
        formatImportCommitMessage({
          importerId: `import-chatgpt\n${marker}` as "import-chatgpt",
          project: "palizade",
          counts: { active: 1, flagged: 0, review: 0, refused: 0 },
        }),
      () =>
        formatImportCommitMessage({
          importerId: "import-claude",
          project: "palizade",
          counts: { active: 0, flagged: 0, review: 0, refused: 2 },
        }),
      () =>
        formatImportCommitMessage({
          importerId: "import-claude",
          project: "palizade",
          counts: { active: -1, flagged: 2, review: 0, refused: 0 },
        }),
      () =>
        formatCatchupCommitMessage({
          writer: "claude-code",
          count: 0,
        }),
    ];

    for (const run of badInputs) {
      let caught: unknown;
      try {
        run();
      } catch (error) {
        caught = error;
      }
      assertNoMarkerInError(caught, marker);
      expect((caught as GitError).code).toBe(GIT_ERROR_CODES.INVALID_GIT_INPUT);
    }
  });
});

describe("git path resolution and containment", () => {
  const tempDirs: string[] = [];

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

  it("normalizes store-relative and absolute paths to forward-slash repo-relative paths", async () => {
    const store = await fs.mkdtemp(path.join(os.tmpdir(), "memoir-git-path-"));
    tempDirs.push(store);

    const id = generateId();
    const rel = path.join("projects", "alpha", `${id}.md`);
    const abs = path.join(store, rel);

    const fromRel = resolveStoreFilePath(store, rel);
    const fromAbs = resolveStoreFilePath(store, abs);

    expect(fromRel.repoRelativePath).toBe(`projects/alpha/${id}.md`);
    expect(fromAbs.repoRelativePath).toBe(`projects/alpha/${id}.md`);
    expect(fromRel.absolutePath).toBe(fromAbs.absolutePath);
  });

  it("rejects escaping paths, .git paths, leading-dash paths, control chars, and directories", async () => {
    const marker = "PATH_SECRET_MARKER_4422";
    const store = await fs.mkdtemp(
      path.join(os.tmpdir(), `memoir-git-${marker}-`),
    );
    tempDirs.push(store);

    const subDir = path.join(store, "projects", "alpha");
    await fs.mkdir(subDir, { recursive: true });

    const syncRejections: Array<[string, string]> = [
      ["..", GIT_FAILURE_REASONS.PATH_OUTSIDE_STORE],
      [`../outside-${marker}.md`, GIT_FAILURE_REASONS.PATH_OUTSIDE_STORE],
      [".", GIT_FAILURE_REASONS.PATH_OUTSIDE_STORE],
      [store, GIT_FAILURE_REASONS.PATH_OUTSIDE_STORE],
      [".git/config", GIT_FAILURE_REASONS.PATH_IN_GIT_DIR],
      [".GIT/hooks/pre-commit", GIT_FAILURE_REASONS.PATH_IN_GIT_DIR],
      ["projects/alpha/.git/note.md", GIT_FAILURE_REASONS.PATH_IN_GIT_DIR],
      ["projects/alpha/.GIT/note.md", GIT_FAILURE_REASONS.PATH_IN_GIT_DIR],
      ["projects/alpha/.git./note.md", GIT_FAILURE_REASONS.PATH_IN_GIT_DIR],
      ["projects/alpha/git~1/note.md", GIT_FAILURE_REASONS.PATH_IN_GIT_DIR],
      [`-dash-${marker}.md`, GIT_FAILURE_REASONS.PATH_OUTSIDE_STORE],
      [
        `projects/alpha/${marker}\nfile.md`,
        GIT_FAILURE_REASONS.PATH_OUTSIDE_STORE,
      ],
      [
        `projects/alpha/${marker}\u0000.md`,
        GIT_FAILURE_REASONS.PATH_OUTSIDE_STORE,
      ],
    ];

    for (const [badPath, expectedReason] of syncRejections) {
      let caught: unknown;
      try {
        resolveStoreFilePath(store, badPath);
      } catch (error) {
        caught = error;
      }
      assertNoMarkerInError(caught, marker);
      expect((caught as GitError).code).toBe(GIT_ERROR_CODES.INVALID_GIT_PATH);
      expect((caught as GitError).reason).toBe(expectedReason);
    }

    let dirError: unknown;
    try {
      await inspectStoreFilePath(store, subDir);
    } catch (error) {
      dirError = error;
    }
    assertNoMarkerInError(dirError, marker);
    expect((dirError as GitError).code).toBe(GIT_ERROR_CODES.INVALID_GIT_PATH);
    expect((dirError as GitError).reason).toBe(GIT_FAILURE_REASONS.NOT_A_FILE);
  });

  it("rejects paths resolving outside the store through a symlinked parent directory", async () => {
    const marker = "SYMLINK_ESCAPE_MARKER_8833";
    const sandbox = await fs.mkdtemp(
      path.join(os.tmpdir(), `memoir-git-link-${marker}-`),
    );
    tempDirs.push(sandbox);

    const store = path.join(sandbox, "store");
    const outside = path.join(sandbox, "outside");
    await fs.mkdir(path.join(store, "projects"), { recursive: true });
    await fs.mkdir(outside, { recursive: true });
    await fs.writeFile(path.join(outside, "escape.md"), "outside\n", "utf8");

    const linkPath = path.join(store, "projects", "linked");
    await fs.symlink(
      outside,
      linkPath,
      process.platform === "win32" ? "junction" : "dir",
    );

    let caught: unknown;
    try {
      await inspectStoreFilePath(store, path.join(linkPath, "escape.md"));
    } catch (error) {
      caught = error;
    }

    assertNoMarkerInError(caught, marker);
    expect((caught as GitError).code).toBe(GIT_ERROR_CODES.INVALID_GIT_PATH);
    expect((caught as GitError).reason).toBe(
      GIT_FAILURE_REASONS.PATH_OUTSIDE_STORE,
    );
  });
});

describe("hermetic git env and args", () => {
  it("strips all inherited GIT_* variables (including tracing and ssh) and sets isolated environment variables", () => {
    const env = buildHermeticGitEnv(
      {
        PATH: "/usr/bin",
        git_dir: "/evil/.git",
        GIT_WORK_TREE: "/evil/work",
        GIT_INDEX_FILE: "/evil/index",
        GIT_CONFIG_GLOBAL: "/evil/.gitconfig",
        GIT_CONFIG_PARAMETERS: "'commit.gpgsign=true'",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "core.hooksPath",
        GIT_CONFIG_VALUE_0: "/evil/hooks",
        GIT_TEMPLATE_DIR: "/evil/templates",
        GIT_AUTHOR_NAME: "Evil",
        GIT_AUTHOR_EMAIL: "evil@example.com",
        GIT_COMMITTER_NAME: "Evil",
        GIT_COMMITTER_EMAIL: "evil@example.com",
        GIT_TRACE: "/evil/trace.log",
        GIT_TRACE2: "/evil/trace2.log",
        GIT_TRACE2_EVENT: "/evil/trace2-event.log",
        GIT_TRACE2_PERF: "/evil/trace2-perf.log",
        GIT_TRACE_SETUP: "/evil/trace-setup.log",
        GIT_SSH: "/evil/ssh",
        GIT_SSH_COMMAND: "/evil/ssh-cmd",
        GIT_EXTERNAL_DIFF: "/evil/diff",
        GIT_CUSTOM_FUTURE_VAR: "stripped",
        EMAIL: "evil@example.com",
        VISUAL: "/evil/visual",
        EDITOR: "/evil/editor",
        PAGER: "/evil/pager",
        CUSTOM_KEEP: "kept",
      },
      { name: "claude-code", email: "claude-code@memoir.invalid" },
    );

    expect(env.CUSTOM_KEEP).toBe("kept");
    expect(env.git_dir).toBeUndefined();
    expect(env.GIT_DIR).toBeUndefined();
    expect(env.GIT_WORK_TREE).toBeUndefined();
    expect(env.GIT_INDEX_FILE).toBeUndefined();
    expect(env.GIT_CONFIG_PARAMETERS).toBeUndefined();
    expect(env.GIT_CONFIG_COUNT).toBeUndefined();
    expect(env.GIT_CONFIG_KEY_0).toBeUndefined();
    expect(env.GIT_CONFIG_VALUE_0).toBeUndefined();
    expect(env.GIT_TEMPLATE_DIR).toBeUndefined();
    expect(env.GIT_TRACE).toBeUndefined();
    expect(env.GIT_TRACE2).toBeUndefined();
    expect(env.GIT_TRACE2_EVENT).toBeUndefined();
    expect(env.GIT_TRACE2_PERF).toBeUndefined();
    expect(env.GIT_TRACE_SETUP).toBeUndefined();
    expect(env.GIT_SSH).toBeUndefined();
    expect(env.GIT_SSH_COMMAND).toBeUndefined();
    expect(env.GIT_EXTERNAL_DIFF).toBeUndefined();
    expect(env.GIT_CUSTOM_FUTURE_VAR).toBeUndefined();
    expect(env.EMAIL).toBeUndefined();
    expect(env.VISUAL).toBeUndefined();
    expect(env.EDITOR).toBeUndefined();
    expect(env.PAGER).toBeUndefined();

    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
    expect(env.GIT_CONFIG_NOSYSTEM).toBe("1");
    expect(env.GIT_CONFIG_GLOBAL).toBe(
      process.platform === "win32" ? "NUL" : "/dev/null",
    );
    expect(env.GIT_ATTR_NOSYSTEM).toBe("1");
    expect(env.GIT_NO_REPLACE_OBJECTS).toBe("1");
    expect(env.GIT_NO_LAZY_FETCH).toBe("1");
    expect(env.GIT_ALLOW_PROTOCOL).toBe("");
    expect(env.GIT_EDITOR).toBe("false");
    expect(env.GIT_PAGER).toBe("cat");
    expect(env.LC_ALL).toBe("C");
    expect(env.LANG).toBe("C");
    expect(env.GIT_AUTHOR_NAME).toBe("claude-code");
    expect(env.GIT_AUTHOR_EMAIL).toBe("claude-code@memoir.invalid");
    expect(env.GIT_COMMITTER_NAME).toBe("claude-code");
    expect(env.GIT_COMMITTER_EMAIL).toBe("claude-code@memoir.invalid");
  });

  it("builds per-command hermetic -c overrides including Windows longpaths and program isolation", () => {
    const winArgs = buildHermeticGitArgs(
      "C:\\empty-hooks",
      ["status"],
      "win32",
    );
    expect(winArgs[0]).toBe("--literal-pathspecs");
    expect(winArgs).toContain("--no-pager");
    expect(winArgs).toContain("core.hooksPath=C:\\empty-hooks");
    expect(winArgs).toContain("commit.gpgsign=false");
    expect(winArgs).toContain("tag.gpgsign=false");
    expect(winArgs).toContain("gpg.program=");
    expect(winArgs).toContain("core.autocrlf=false");
    expect(winArgs).toContain("core.safecrlf=false");
    expect(winArgs).toContain("core.eol=lf");
    expect(winArgs).toContain("core.quotepath=false");
    expect(winArgs).toContain("core.fsmonitor=false");
    expect(winArgs).toContain("core.untrackedCache=false");
    expect(winArgs).toContain("core.editor=false");
    expect(winArgs).toContain("sequence.editor=false");
    expect(winArgs).toContain("core.pager=cat");
    expect(winArgs).toContain("core.sshCommand=false");
    expect(winArgs).toContain("core.askPass=");
    expect(winArgs).toContain("credential.helper=");
    expect(winArgs).toContain("diff.external=");
    expect(winArgs).toContain("init.templateDir=");
    expect(winArgs).toContain("commit.template=");
    expect(winArgs).toContain("user.useConfigOnly=false");
    expect(winArgs).toContain("protocol.allow=never");
    expect(winArgs).toContain("protocol.ext.allow=never");
    expect(winArgs).toContain("protocol.file.allow=never");
    expect(winArgs).toContain("core.splitIndex=false");
    expect(winArgs).toContain("gc.auto=0");
    expect(winArgs).toContain("maintenance.auto=false");
    expect(winArgs).toContain("i18n.commitEncoding=utf-8");
    expect(winArgs).toContain("core.longpaths=true");
    expect(winArgs.at(-1)).toBe("status");

    const linuxArgs = buildHermeticGitArgs(
      "/tmp/empty-hooks",
      ["status"],
      "linux",
    );
    expect(linuxArgs).not.toContain("core.longpaths=true");
    expect(linuxArgs.at(-1)).toBe("status");
  });
});
