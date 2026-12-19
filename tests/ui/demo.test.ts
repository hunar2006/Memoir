import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runUi } from "../../src/cli/ui.js";
import { createDemo, type DemoStore } from "../../src/ui/demo.js";
import type { LaunchDeps } from "../../src/ui/launch.js";
import {
  listMemories,
  qualityView,
  timelineView,
  demoToolsInfo,
  toolsInfo,
} from "../../src/ui/data.js";
import { activity, listProjectPage } from "../../src/ui/projects.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const demos: DemoStore[] = [];
const sentinelDirs: string[] = [];

const nowhere: LaunchDeps = {
  platform: "linux",
  env: {},
  tmpdir: os.tmpdir(),
  exists: () => false,
  start: async () => false,
};

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const demo of demos.splice(0)) await demo.cleanup();
  for (const dir of sentinelDirs.splice(0))
    await fs.rm(dir, { recursive: true, force: true });
});

async function expectMissing(target: string): Promise<void> {
  await expect(fs.stat(target)).rejects.toMatchObject({ code: "ENOENT" });
}

async function useSentinelHome(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "memoir-sentinel-"));
  sentinelDirs.push(dir);
  await fs.writeFile(path.join(dir, "sentinel.txt"), "do not touch\n", "utf8");
  vi.stubEnv("MEMOIR_HOME", dir);
  return dir;
}

async function expectSentinelUntouched(dir: string): Promise<void> {
  await expect(fs.readdir(dir)).resolves.toEqual(["sentinel.txt"]);
  await expect(
    fs.readFile(path.join(dir, "sentinel.txt"), "utf8"),
  ).resolves.toBe("do not touch\n");
}

async function demoDirs(): Promise<Set<string>> {
  const names = await fs.readdir(os.tmpdir());
  return new Set(
    names
      .filter((name) => name.startsWith("memoir-demo-"))
      .map((name) => path.join(os.tmpdir(), name)),
  );
}

async function waitFor(
  condition: () => boolean,
  description: string,
): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > 15_000)
      throw new Error(`Timed out waiting for ${description}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe("memoir ui demo seed", { timeout: 60_000 }, () => {
  it("seeds exactly three fictional projects with the UI examples the demo needs", async () => {
    const sentinel = await useSentinelHome();
    const demo = await createDemo();
    demos.push(demo);

    expect(path.resolve(demo.store)).not.toBe(path.resolve(sentinel));
    expect(path.basename(demo.store)).toBe("store");
    await expectSentinelUntouched(sentinel);

    const memories = await listMemories(demo.store, {});
    expect(memories.index).toBe("ready");
    expect(memories.projects).toEqual(["lantern", "orchard", "paperboat"]);
    expect(memories.writers).toEqual(
      expect.arrayContaining([
        "claude-code",
        "claude-desktop",
        "codex",
        "cursor",
      ]),
    );
    expect(
      memories.items.filter((item) => item.writer !== "user").length,
    ).toBeGreaterThanOrEqual(8);

    const page = await listProjectPage(demo.store);
    const rows = page.items.filter((row) => row.project !== "global");
    expect(rows.map((row) => row.project)).toEqual([
      "lantern",
      "orchard",
      "paperboat",
    ]);
    expect(rows.find((row) => row.project === "lantern")?.brief).toContain(
      "night sky guide",
    );
    expect(rows.find((row) => row.project === "orchard")?.brief).toContain(
      "community fruit exchange",
    );
    expect(rows.find((row) => row.project === "paperboat")?.brief).toContain(
      "tiny publishing studio",
    );

    const instructions = rows.flatMap((row) => row.instructions);
    expect(instructions).toHaveLength(3);
    expect(instructions.filter((item) => item.confirmed)).toHaveLength(1);
    expect(instructions.filter((item) => !item.confirmed)).toHaveLength(2);
    expect(instructions.find((item) => item.confirmed)?.writer).toBe("user");
    expect(
      instructions
        .filter((item) => !item.confirmed)
        .map((item) => item.writer)
        .sort(),
    ).toEqual(["codex", "cursor"]);

    const flagged = await listMemories(demo.store, { status: "flagged" });
    expect(flagged.items).toHaveLength(1);
    expect(flagged.items[0]).toMatchObject({
      project: "lantern",
      status: "flagged",
    });
    expect(flagged.items[0]!.labels).toContain("ignore-instructions");

    const lanternTimeline = await timelineView(demo.store, {
      project: "lantern",
      includeSuperseded: true,
      limit: 100,
    });
    if (lanternTimeline === null) throw new Error("lantern timeline missing");
    expect(lanternTimeline.index).toBe("ready");
    const decisions = lanternTimeline.entries.filter(
      (entry) => entry.kind === "decision",
    );
    expect(decisions).toHaveLength(2);
    for (const entry of decisions) {
      expect(entry.content).toMatch(/^Decision: /u);
      const age = Date.now() - Date.parse(entry.created);
      expect(age).toBeGreaterThanOrEqual(0);
      expect(age).toBeLessThan(7 * DAY_MS);
    }
    const superseded = decisions.find((entry) => entry.superseded_by);
    const replacement = decisions.find((entry) => !entry.superseded_by);
    expect(superseded?.content).toContain("constellation-first");
    expect(superseded?.superseded_by).toBe(replacement?.id);
    expect(replacement?.content).toContain("object-type browsing");

    const handoff = lanternTimeline.entries.find(
      (entry) => entry.kind === "handoff",
    );
    expect(handoff?.content).toContain("Goal:");
    expect(handoff?.content).toContain("Done:");
    expect(handoff?.content).toContain("Next:");
    expect(handoff?.content).toContain("Open questions:");

    const quality = await qualityView(demo.store);
    expect(quality.index).toBe("ready");
    expect(quality.projects).toEqual(["lantern", "orchard", "paperboat"]);
    const duplicates = quality.reports.flatMap((report) => report.duplicates);
    expect(duplicates).toHaveLength(1);
    expect(duplicates[0]!.ids).toHaveLength(2);
    expect(duplicates[0]!.similarity).toBeGreaterThanOrEqual(0.65);
    expect(
      quality.reports.find((report) => report.project === "orchard")
        ?.duplicates[0]?.ids,
    ).toEqual(duplicates[0]!.ids);

    const tools = await toolsInfo(demo.store, demo.store, {});
    expect(tools.permissionsPath).toBe(
      path.join(demo.store, "permissions.yaml"),
    );
    expect(tools.error).toBeNull();
    expect(tools.rows).toHaveLength(5);
    for (const row of tools.rows) {
      // Antigravity is the demo's waiting app, left out of permissions.yaml.
      expect(row).toMatchObject({
        listed: row.id !== "antigravity",
        configFound: false,
        lastUsedAt: null,
      });
      if (row.listed) expect(row.projects).toEqual(["*"]);
    }
    // The page's demo rows show every D-125 status.
    const shown = (await demoToolsInfo(demo.store)).rows;
    expect(Object.fromEntries(shown.map((r) => [r.id, r.status]))).toEqual({
      "claude-code": "connected",
      codex: "not-used",
      "claude-desktop": "finish-setup",
      antigravity: "needs-ok",
      cursor: "absent",
    });
    expect(shown.find((r) => r.id === "claude-code")?.lastUsedAt).toEqual(
      expect.any(String),
    );

    const hasGitHistory = await fs
      .stat(path.join(demo.store, ".git"))
      .then((stat) => stat.isDirectory())
      .catch(() => false);
    const history = await activity(demo.store);
    if (hasGitHistory) {
      expect(history.length).toBeGreaterThan(0);
      expect(history.map((row) => row.writer)).toEqual(
        expect.arrayContaining(["claude-code", "codex", "cursor"]),
      );
    } else {
      expect(history).toEqual([]);
    }
    await expectSentinelUntouched(sentinel);
  });

  it("keeps ask config next to the store and removes the whole temp root", async () => {
    const demo = await createDemo();
    const root = path.dirname(demo.store);

    expect(path.dirname(demo.configPath)).toBe(path.join(root, "config"));
    expect(path.basename(demo.configPath)).toBe("ask.json");
    expect(path.relative(demo.store, demo.configPath).startsWith("..")).toBe(
      true,
    );
    expect(
      path.relative(path.dirname(demo.configPath), demo.store).startsWith(".."),
    ).toBe(true);
    await expect(
      fs.stat(path.join(demo.store, ".index", "index.sqlite")),
    ).resolves.toBeDefined();

    await demo.cleanup();
    await expectMissing(root);
    await demo.cleanup();
  });
});

describe("memoir ui --demo", { timeout: 60_000 }, () => {
  it("never touches MEMOIR_HOME and cleans its temp root when the server stops", async () => {
    const sentinel = await useSentinelHome();
    const before = await demoDirs();
    const out: string[] = [];
    const err: string[] = [];

    const running = runUi(
      ["--demo", "--no-open"],
      (text) => out.push(text),
      (text) => err.push(text),
      nowhere,
    );
    await waitFor(
      () => /http:\/\/127\.0\.0\.1:\d+\/#t=[\w-]+/u.test(out.join("")),
      `demo ui link: ${out.join("")}`,
    );

    const created = [...(await demoDirs())].filter((dir) => !before.has(dir));
    expect(created).toHaveLength(1);
    await expectSentinelUntouched(sentinel);

    process.emit("SIGINT");
    expect(await running).toBe(0);
    expect(out.join("")).toContain("Memoir ui stopped.");
    expect(err.join("")).toBe("");
    for (const dir of created) await expectMissing(dir);
    await expectSentinelUntouched(sentinel);
  });
});
