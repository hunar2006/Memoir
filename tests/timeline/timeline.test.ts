import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveTimeArg, runTimeline } from "../../src/cli/timeline.js";
import { buildCursorScopeKey, decodeCursor } from "../../src/index/cursor.js";
import {
  INDEX_ERROR_CODES,
  openIndex,
  startIndex,
  type MemoryIndex,
} from "../../src/index/index.js";
import {
  generateId,
  writeMemoryFile,
  type MemoryFile,
} from "../../src/store/index.js";
import {
  classifyKind,
  formatTimelineText,
  readTimeline,
} from "../../src/timeline/index.js";

const NOW = Date.UTC(2026, 11, 7, 12, 0, 0);
const iso = (t: number) => new Date(t).toISOString().replace(".000", "");

let store: string;
let previousHome: string | undefined;
const handles: MemoryIndex[] = [];

beforeEach(async () => {
  store = await fs.mkdtemp(path.join(os.tmpdir(), "memoir-timeline-"));
  await fs.mkdir(path.join(store, "projects"));
  previousHome = process.env.MEMOIR_HOME;
  process.env.MEMOIR_HOME = store;
});

afterEach(async () => {
  while (handles.length > 0) handles.pop()?.close();
  if (previousHome === undefined) delete process.env.MEMOIR_HOME;
  else process.env.MEMOIR_HOME = previousHome;
  await fs.rm(store, { recursive: true, force: true });
});

let seq = 0;
function note(
  hoursAgo: number,
  overrides: Partial<MemoryFile> = {},
): MemoryFile {
  seq += 1;
  const t = NOW - hoursAgo * 3_600_000 - (seq % 60) * 1000;
  return {
    id: generateId(t),
    project: "alpha",
    tags: [],
    writer: "claude-code",
    created: iso(t),
    status: "active",
    body: `Timeline body ${seq}.`,
    ...overrides,
  };
}

async function seed(notes: MemoryFile[]): Promise<MemoryIndex> {
  for (const n of notes) await writeMemoryFile(store, n);
  (await startIndex(store, { logger: () => {} })).index.close();
  const index = await openIndex(store, { mode: "readonly" });
  handles.push(index);
  return index;
}

async function cli(args: string[]) {
  const r = { out: "", err: "" };
  const code = await runTimeline(args, {
    out: (t) => (r.out += t),
    err: (t) => (r.err += t),
    now: NOW,
  });
  return { code, ...r };
}

function fixture() {
  const old = note(200, { body: "Old plan." });
  return {
    old,
    notes: [
      old,
      note(1, {
        tags: ["handoff"],
        git_branch: "main",
        body: "Handoff: tests pass.\nNext: ship.",
      }),
      note(2, {
        project: "beta",
        writer: "cursor",
        git_branch: "feat-x",
        body: "Decision: use SQLite.",
      }),
      note(30, { tags: ["brief"], body: "Project brief." }),
      note(50, { writer: "codex", git_branch: "main", body: "Plain note." }),
      note(100, { project: "beta", supersedes: [], body: "Beta older note." }),
      note(3, { supersedes: [old.id], body: "New plan replaces old." }),
      note(4, { tags: ["instruction"], body: "Always run lint." }),
    ],
  };
}

describe("timeline filters", () => {
  it("filters by project, branch, writer, since, until and superseded", async () => {
    const { old, notes } = fixture();
    const index = await seed(notes);
    const all = readTimeline(index, {});
    expect(all.entries).toHaveLength(6); // instruction and superseded hidden
    expect(all.projects).toEqual(["alpha", "beta"]);
    const created = all.entries.map((e) => e.created);
    expect([...created].sort().reverse()).toEqual(created);

    expect(
      readTimeline(index, { project: "beta" }).entries.every(
        (e) => e.project === "beta",
      ),
    ).toBe(true);
    expect(
      readTimeline(index, { branch: "main" }).entries.map((e) => e.summary),
    ).toEqual(["Handoff: tests pass.", "Plain note."]);
    expect(readTimeline(index, { writer: "cursor" }).entries).toHaveLength(1);

    const since24 = readTimeline(index, { since: resolveTimeArg("24h", NOW) });
    expect(
      since24.entries.every((e) => Date.parse(e.created) >= NOW - 86_400_000),
    ).toBe(true);
    expect(since24.entries).toHaveLength(3);
    expect(
      readTimeline(index, { since: resolveTimeArg("7d", NOW) }).entries,
    ).toHaveLength(6);
    expect(
      readTimeline(index, { since: resolveTimeArg("3d", NOW) }).entries,
    ).toHaveLength(5);
    expect(
      readTimeline(index, { since: iso(NOW - 2.5 * 3_600_000) }).entries,
    ).toHaveLength(2);
    expect(
      readTimeline(index, { until: iso(NOW - 40 * 3_600_000) }).entries.map(
        (e) => e.summary,
      ),
    ).toEqual(["Plain note.", "Beta older note."]);

    const withOld = readTimeline(index, { includeSuperseded: true });
    expect(
      withOld.entries.find((e) => e.id === old.id)?.superseded_by,
    ).toBeDefined();
    expect(
      readTimeline(index, { includeInstructions: true }).entries.some(
        (e) => e.kind === "instruction",
      ),
    ).toBe(true);
    expect(
      readTimeline(index, { projects: ["beta"], project: "alpha" }).entries,
    ).toEqual([]);
    expect(readTimeline(index, { projects: ["beta"] }).projects).toEqual([
      "beta",
    ]);
  });

  it("rejects bad timestamps and limits with INVALID_FILTER", async () => {
    const index = await seed([note(1)]);
    for (const bad of [
      { since: "yesterday-ish" },
      { until: "2026-13-45" },
      { since: "Dec 7" },
      { limit: 0 },
    ]) {
      expect(() => readTimeline(index, bad)).toThrowError(
        expect.objectContaining({ code: INDEX_ERROR_CODES.INVALID_FILTER }),
      );
    }
    expect(() => index.list({ branch: 5 as unknown as string })).toThrowError(
      expect.objectContaining({ code: INDEX_ERROR_CODES.INVALID_FILTER }),
    );
  });

  it("classifies kinds from tags and leading markers", () => {
    expect(classifyKind(["brief"], "x")).toBe("brief");
    expect(classifyKind(["handoff"], "x")).toBe("handoff");
    expect(classifyKind(["instruction", "brief"], "x")).toBe("instruction");
    expect(classifyKind(["decision"], "x")).toBe("decision");
    expect(classifyKind([], "## Decision: pick A")).toBe("decision");
    expect(classifyKind([], "D-91 accepted")).toBe("decision");
    expect(classifyKind([], "Handoff for tomorrow")).toBe("handoff");
    expect(classifyKind([], "Undecided yet")).toBe("note");
  });
});

describe("timeline pagination and cursors", () => {
  it("pages with no duplicates or gaps and binds cursors to the filter", async () => {
    const notes = Array.from({ length: 23 }, (_, i) =>
      note(i, {
        git_branch: i % 2 ? "main" : "dev",
        writer: i % 3 ? "codex" : "cursor",
      }),
    );
    const index = await seed(notes);
    const seen: string[] = [];
    let cursor: string | undefined;
    let firstCursor: string | null = null;
    do {
      const page = readTimeline(index, {
        branch: "main",
        limit: 4,
        ...(cursor ? { cursor } : {}),
      });
      firstCursor ??= page.nextCursor;
      seen.push(...page.entries.map((e) => e.id));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    const expected = notes
      .filter((n) => n.git_branch === "main")
      .map((n) => n.id)
      .sort()
      .reverse();
    expect(seen).toEqual(expected);
    expect(new Set(seen).size).toBe(seen.length);

    for (const other of [
      {},
      { branch: "dev" },
      { since: iso(NOW - 3_600_000 * 100) },
      { until: iso(NOW) },
    ]) {
      expect(() =>
        readTimeline(index, { ...other, cursor: firstCursor! }),
      ).toThrowError(
        expect.objectContaining({ code: INDEX_ERROR_CODES.INVALID_CURSOR }),
      );
    }
  });

  it("keeps scope keys and cursors identical when timeline filters are unset", async () => {
    const index = await seed(
      Array.from({ length: 5 }, (_, i) => note(i, { writer: "codex" })),
    );
    const legacy = {
      kind: "list" as const,
      project: "alpha",
      projects: null,
      tags: null,
      writer: "codex",
      status: null,
    };
    const legacyKey = createHash("sha256")
      .update(JSON.stringify(legacy), "utf8")
      .digest("hex");
    expect(buildCursorScopeKey(legacy)).toBe(legacyKey);
    expect(
      buildCursorScopeKey({
        ...legacy,
        branch: null,
        since: null,
        until: null,
        includeInstructions: false,
      }),
    ).toBe(legacyKey);

    const page = index.list({ project: "alpha", writer: "codex", limit: 2 });
    const last = page.items[1]!;
    expect(decodeCursor(page.nextCursor, legacyKey)).toEqual({
      created: last.created,
      id: last.id,
    });
    expect(buildCursorScopeKey({ ...legacy, branch: "main" })).not.toBe(
      legacyKey,
    );
  });
});

describe("formatTimelineText", () => {
  it("groups by date with time, project, branch, writer and kind", async () => {
    const index = await seed(fixture().notes);
    const result = readTimeline(index, {});
    const text = formatTimelineText(result);
    expect(text).toContain("\n2026-12-07 (UTC)\n");
    expect(text).toMatch(
      / {2}\d{2}:\d{2} \[alpha\] \(main\) claude-code \[handoff\] Handoff: tests pass\.\n/u,
    );
    expect(text).not.toContain("Next: ship.");
    expect(formatTimelineText(result, { full: true })).toContain(
      "      Next: ship.",
    );
    expect(formatTimelineText(result, { compact: true })).toMatch(
      /^2026-12-07 \d{2}:\d{2} \[alpha\]/mu,
    );
    expect(formatTimelineText({ ...result, entries: [] })).toBe(
      "No notes match this timeline.\n",
    );
  });
});

describe("memoir timeline CLI", () => {
  it("prints across all projects, JSON, full bodies and pages", async () => {
    await seed(fixture().notes);
    const text = await cli([]);
    expect(text.code).toBe(0);
    expect(text.out).toContain("[beta]");
    expect(text.out).toContain("[alpha]");

    const json = await cli(["--json", "--project", "alpha", "--since", "7d"]);
    const parsed = JSON.parse(json.out);
    expect(parsed.filters.project).toBe("alpha");
    expect(
      parsed.entries.every((e: { project: string }) => e.project === "alpha"),
    ).toBe(true);
    expect(parsed.entries[0]).toMatchObject({
      kind: "handoff",
      git_branch: "main",
    });

    expect((await cli(["--full", "--branch", "main"])).out).toContain(
      "Next: ship.",
    );
    const paged = await cli(["--limit", "2"]);
    const token = /--cursor (\S+)/u.exec(paged.out)?.[1];
    expect(token).toBeDefined();
    expect((await cli(["--limit", "2", "--cursor", token!])).code).toBe(0);
    expect((await cli(["--cursor", token!])).code).toBe(0);
    expect((await cli(["--writer", "codex", "--cursor", token!])).code).toBe(1);
  });

  it("handles an empty store and rejects bad arguments", async () => {
    const empty = await cli([]);
    expect(empty).toMatchObject({
      code: 0,
      out: "No notes match this timeline.\n",
    });
    expect(JSON.parse((await cli(["--json"])).out).entries).toEqual([]);
    for (const bad of [
      ["--limit", "0"],
      ["--limit", "201"],
      ["--nope"],
      ["--project", "Bad Slug"],
      ["--since", "soon"],
      ["extra"],
    ]) {
      expect((await cli(bad)).code).toBe(1);
    }
    process.env.MEMOIR_HOME = path.join(store, "missing");
    expect((await cli([])).code).toBe(1);
  });
});

describe("timeline latency", () => {
  it("serves 25 paged queries over 1,000 notes with p95 under 20 ms", async () => {
    const projects = ["alpha", "beta", "gamma", "delta", "omega"];
    const writers = ["claude-code", "cursor", "codex", "windsurf"];
    const branches = ["main", "dev", "feat-a", "feat-b"];
    const notes = Array.from({ length: 1000 }, (_, i) =>
      note(i * 0.5, {
        project: projects[i % projects.length]!,
        writer: writers[i % writers.length]!,
        git_branch: branches[i % 3]!,
        tags: i % 50 === 0 ? ["handoff"] : i % 37 === 0 ? ["decision"] : [],
        body: `Realistic note ${i} about module ${i % 17}.\nDetails line two with more text for body ${i}.`,
      }),
    );
    const index = await seed(notes);

    const runs: number[] = [];
    let cursor: string | null = null;
    const variants = [
      () => readTimeline(index, {}),
      () => readTimeline(index, { project: "gamma" }),
      () => readTimeline(index, { branch: "feat-a" }),
      () =>
        readTimeline(index, {
          project: "beta",
          since: resolveTimeArg("7d", NOW),
        }),
      () => {
        const r = readTimeline(index, { ...(cursor ? { cursor } : {}) });
        cursor = r.nextCursor;
        return r;
      },
    ];
    readTimeline(index, {}); // warm the statement cache
    for (let i = 0; i < 25; i += 1) {
      const start = performance.now();
      const r = variants[i % variants.length]!();
      runs.push(performance.now() - start);
      expect(r.entries.length).toBeGreaterThan(0);
    }
    runs.sort((a, b) => a - b);
    const p50 = runs[Math.floor(runs.length * 0.5)]!;
    const p95 = runs[Math.ceil(runs.length * 0.95) - 1]!;
    console.log(
      `timeline latency over 1000 notes: p50=${p50.toFixed(2)}ms p95=${p95.toFixed(2)}ms`,
    );
    expect(p95).toBeLessThan(20);
  }, 120_000);
});
