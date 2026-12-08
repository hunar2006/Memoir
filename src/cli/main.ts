#!/usr/bin/env node
import module from "node:module";
import { silenceSqliteExperimentalWarning } from "./warnings.js";
import { packageVersion } from "../version.js";

try {
  module.enableCompileCache?.();
} catch {
  // The compile cache only speeds up later starts.
}
silenceSqliteExperimentalWarning();

const args = process.argv.slice(2);
const command = args[0] ?? "serve";

const HELP = `Usage: memoir [serve|reindex|setup|disconnect|init|import|export|add|brief|instruct|context|continue|handoff|doctor|timeline|semantic|link|approve|reject|delete|status|ui]

  setup            Create the store and connect Claude, Cursor and Codex
  disconnect       Remove Memoir from your tools (keeps your notes)
  status           Show the store, memory counts, index and git
  ui               Open the Memoir page to review notes and manage projects
  approve <id>     Move a held note into the store (asks first)
  reject <id>      Delete a held note (asks first; git can restore it)
  delete <id>      Delete a memory (asks first; git can restore it)
  add "<text>"     Save a note yourself (needs --project)
  brief            Show or set a project's brief, which agents read first
  instruct         List or add instructions for a project, or global
  context          Print a project's context to paste into ChatGPT or claude.ai
  continue         Print a ready-to-continue briefing for the current project and branch
  handoff "<goal>" Save a structured handoff for the current branch
  doctor           Find duplicates, contradictions and stale notes (read only)
  timeline         Show recent notes across projects, newest first
  semantic         Show or toggle optional local semantic search
  link [<name>]    Tie this folder to a project, or show which one it gets
  import claude    Import pasted Claude memory text, one memory per line
  import chatgpt-memories  Import pasted ChatGPT memory text the same way
  import repo      Import a repo's AGENTS.md, CLAUDE.md and Cursor rules
  export           Write a project's brief and instructions into a rules file
  reindex          Rebuild the search index from the note files
  init             Create the store without connecting any tools
  serve            Run the MCP server (your AI tools start this)

  memoir --version prints the version. Set MEMOIR_HOME to use another store folder.
`;

try {
  if (args.length === 1 && ["help", "--help", "-h"].includes(command)) {
    process.stdout.write(HELP);
  } else if (args.length === 1 && ["--version", "-v"].includes(command)) {
    process.stdout.write(`${packageVersion()}\n`);
  } else if (args.length <= 1 && command === "serve") {
    const [{ serve }, { resolveStorePath }] = await Promise.all([
      import("../server/stdio.js"),
      import("../store/paths.js"),
    ]);
    await serve(resolveStorePath());
  } else if (
    command === "__daemon" &&
    args.length === 3 &&
    args[1] === "--store" &&
    args[2]
  ) {
    const { runStoreDaemon } = await import("../daemon/host.js");
    await runStoreDaemon(args[2]);
  } else if (args.length === 1 && command === "reindex") {
    const [
      { createStoreGit },
      { flushGitJournalIfPresent },
      { rebuildIndex },
      { resolveStorePath },
      { withWriteLock },
      { assertStoreAvailable },
    ] = await Promise.all([
      import("../git/client.js"),
      import("../git/background.js"),
      import("../index/memory-index.js"),
      import("../store/paths.js"),
      import("../store/lock.js"),
      import("../tools/context.js"),
    ]);
    const store = resolveStorePath();
    await assertStoreAvailable(store);
    const git = createStoreGit({
      stderr: (line) => process.stderr.write(line),
    });
    const stats = await withWriteLock(store, async (lock) => {
      await lock.assertHeld();
      await flushGitJournalIfPresent(store);
      return rebuildIndex(store, {
        git,
        assertWriteLock: () => lock.assertHeld(),
      });
    });
    process.stdout.write(
      `Indexed ${stats.indexed} memories. Skipped ${stats.skipped}.\n`,
    );
  } else if (command === "init") {
    const { runInit } = await import("./init.js");
    process.exitCode = await runInit(args.slice(1));
  } else if (command === "setup") {
    const { runSetup } = await import("./setup.js");
    process.exitCode = await runSetup(args.slice(1));
  } else if (command === "disconnect") {
    const { runDisconnect } = await import("./disconnect.js");
    process.exitCode = await runDisconnect(args.slice(1));
  } else if (command === "import") {
    const { runImportCommand } = await import("./import.js");
    process.exitCode = await runImportCommand(args.slice(1));
  } else if (command === "approve") {
    const { runApprove } = await import("./note-actions.js");
    process.exitCode = await runApprove(args.slice(1));
  } else if (command === "reject") {
    const { runReject } = await import("./note-actions.js");
    process.exitCode = await runReject(args.slice(1));
  } else if (command === "delete") {
    const { runDelete } = await import("./note-actions.js");
    process.exitCode = await runDelete(args.slice(1));
  } else if (command === "add") {
    const { runAddCommand } = await import("./add.js");
    process.exitCode = await runAddCommand(args.slice(1));
  } else if (command === "context") {
    const { runContextCommand } = await import("./context.js");
    process.exitCode = await runContextCommand(args.slice(1));
  } else if (command === "continue") {
    const { runContinueCommand } = await import("./continue.js");
    process.exitCode = await runContinueCommand(args.slice(1));
  } else if (command === "handoff") {
    const { runHandoffCommand } = await import("./handoff.js");
    process.exitCode = await runHandoffCommand(args.slice(1));
  } else if (command === "doctor") {
    const { runDoctorCommand } = await import("./doctor.js");
    process.exitCode = await runDoctorCommand(args.slice(1));
  } else if (command === "timeline") {
    const { runTimeline } = await import("./timeline.js");
    process.exitCode = await runTimeline(args.slice(1));
  } else if (command === "semantic") {
    const { runSemanticCommand } = await import("./semantic.js");
    process.exitCode = await runSemanticCommand(args.slice(1));
  } else if (command === "export") {
    const { runExportCommand } = await import("./rules.js");
    process.exitCode = await runExportCommand(args.slice(1));
  } else if (command === "instruct") {
    const { runInstructCommand } = await import("./instruct.js");
    process.exitCode = await runInstructCommand(args.slice(1));
  } else if (command === "brief") {
    const { runBriefCommand } = await import("./brief.js");
    process.exitCode = await runBriefCommand(args.slice(1));
  } else if (command === "link") {
    const { runLinkCommand } = await import("./link.js");
    process.exitCode = await runLinkCommand(args.slice(1));
  } else if (command === "status") {
    const { runStatus } = await import("./status.js");
    process.exitCode = await runStatus(args.slice(1));
  } else if (command === "ui") {
    const { runUi } = await import("./ui.js");
    process.exitCode = await runUi(args.slice(1));
  } else {
    process.stderr.write(HELP);
    process.exitCode = 1;
  }
} catch (error) {
  const { errorCode, failureCode, storeUnavailable } =
    await import("../tools/errors.js");
  const code =
    errorCode(error) === "LOCK_TIMEOUT"
      ? "LOCK_TIMEOUT"
      : storeUnavailable(error)
        ? "STORE_UNAVAILABLE"
        : failureCode(error);
  process.stderr.write(`[memoir] ${code}\n`);
  process.exitCode = 1;
}
