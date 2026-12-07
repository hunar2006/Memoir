import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runAddCommand } from "../../src/cli/add.js";
import { runBriefCommand } from "../../src/cli/brief.js";
import { runImportCommand } from "../../src/cli/import.js";
import { runInstructCommand } from "../../src/cli/instruct.js";
import {
  EXPORT_LIMIT,
  exportBlock,
  MARK_END,
  MARK_START,
  runExportCommand,
  spliceBlock,
  splitRuleFile,
} from "../../src/cli/rules.js";
import { projectDir } from "../../src/store/index.js";

let root: string;
let store: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "memoir-rules-"));
  store = path.join(root, "store");
  await fs.mkdir(path.join(store, "projects"), { recursive: true });
  await fs.mkdir(path.join(store, "review"));
  vi.stubEnv("MEMOIR_HOME", store);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});

const io = () => {
  const r = { out: "", err: "" };
  return {
    r,
    io: { out: (t: string) => (r.out += t), err: (t: string) => (r.err += t) },
  };
};

describe("rule file helpers", () => {
  it("splits by heading, dropping frontmatter, empty sections and Memoir's block", () => {
    const text = [
      "---",
      "alwaysApply: true",
      "---",
      "# Title",
      "",
      "## Stack",
      "Use pnpm.",
      "## Empty",
      "",
      MARK_START,
      "- exported note",
      MARK_END,
      "## Tests",
      "Run vitest.",
    ].join("\n");
    expect(splitRuleFile(text)).toEqual([
      "## Stack\nUse pnpm.",
      "## Tests\nRun vitest.",
    ]);
  });

  it("replaces only its own block and stays inside the limit", () => {
    const first = spliceBlock(
      "# Rules\nKeep this.\n",
      exportBlock("p", undefined, ["a"]),
    );
    expect(first).toContain("Keep this.");
    const second = spliceBlock(first, exportBlock("p", "Brief.", ["b"]));
    expect(second.match(/memoir:start/gu)).toHaveLength(1);
    expect(second).toContain("- b");
    expect(second).not.toContain("- a");
    const big = exportBlock(
      "p",
      undefined,
      Array.from({ length: 500 }, (_, i) => `note ${i} `.repeat(10)),
    );
    expect(big.length).toBeLessThanOrEqual(EXPORT_LIMIT);
    expect(big).toMatch(/more notes are in Memoir/u);
  });
});

describe("memoir export (D-81)", { timeout: 30_000 }, () => {
  it("writes the brief and instructions, adds notes only when asked, and only with --yes", async () => {
    const quiet = { out: () => {} };
    await runBriefCommand(["--project", "fec", "SPX pricing project."], quiet);
    await runInstructCommand(["--project", "fec", "Use pnpm, not npm."], quiet);
    await runAddCommand(["Mine: use daily data.", "--project", "fec"], quiet);
    await runImportCommand(["chatgpt-memories", "--project", "fec"], {
      out: () => {},
      stdin: (async function* () {
        yield Buffer.from("- From ChatGPT: showcase Dec 7\n");
      })(),
    });
    const target = path.join(root, "AGENTS.md");
    await fs.writeFile(target, "# Agents\nOwn rules.\n");

    const dry = io();
    expect(
      await runExportCommand(["--project", "fec", "--to", target], dry.io),
    ).toBe(0);
    expect(dry.r.out).toContain("Nothing written");
    expect(dry.r.out).toContain("1 instructions and 0 notes");
    expect(await fs.readFile(target, "utf8")).toBe("# Agents\nOwn rules.\n");

    await runExportCommand(
      ["--project", "fec", "--to", target, "--yes"],
      io().io,
    );
    let written = await fs.readFile(target, "utf8");
    expect(written).toContain("Own rules.");
    expect(written).toContain("SPX pricing project.");
    expect(written).toMatch(
      /### Instructions\n\n- \[user, \d{4}-\d{2}-\d{2}\] Use pnpm, not npm\./u,
    );
    expect(written).not.toContain("Mine: use daily data.");

    await runExportCommand(
      ["--project", "fec", "--to", target, "--yes", "--include-notes"],
      io().io,
    );
    written = await fs.readFile(target, "utf8");
    expect(written).toContain("- Mine: use daily data.");
    expect(written).not.toContain("From ChatGPT");

    await runExportCommand(
      ["--project", "fec", "--to", target, "--yes", "--include-agents"],
      io().io,
    );
    expect(await fs.readFile(target, "utf8")).toContain("From ChatGPT");
  });
});

describe("memoir import repo (D-81)", { timeout: 30_000 }, () => {
  it("dry runs by default, then imports sections as import-repo", async () => {
    const repo = path.join(root, "repo");
    await fs.mkdir(path.join(repo, ".cursor", "rules"), { recursive: true });
    await fs.writeFile(
      path.join(repo, "AGENTS.md"),
      "## Build\nRun pnpm build.\n## Style\nNo semicolons.\n",
    );
    await fs.writeFile(
      path.join(repo, ".cursor", "rules", "db.mdc"),
      "---\nglobs: '*.sql'\n---\n## Database\nUse Postgres.\n",
    );

    const dry = io();
    expect(
      await runImportCommand(["repo", repo, "--project", "app"], dry.io),
    ).toBe(0);
    expect(dry.r.out).toContain("AGENTS.md: 2 sections");
    expect(dry.r.out).toContain(
      ".cursor/rules/db.mdc".replaceAll("/", path.sep),
    );
    expect(dry.r.out).toContain("Run again with --yes");
    expect(await fs.readdir(projectDir(store, "app")).catch(() => [])).toEqual(
      [],
    );

    const real = io();
    expect(
      await runImportCommand(
        ["repo", repo, "--project", "app", "--yes"],
        real.io,
      ),
    ).toBe(0);
    expect(real.r.out).toContain("3 active");
    const [file] = await fs.readdir(projectDir(store, "app"));
    expect(
      await fs.readFile(path.join(projectDir(store, "app"), file!), "utf8"),
    ).toContain("writer: import-repo");
  });
});
