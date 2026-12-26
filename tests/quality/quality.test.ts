import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runDoctorCommand } from "../../src/cli/doctor.js";
import {
  indexFilePath,
  openIndex,
  type IndexedMemory,
} from "../../src/index/index.js";
import {
  analyzeIndexedProject,
  extractFileRefs,
  findContradictions,
  findDuplicates,
  type AnalyzeOptions,
  type QualityReport,
} from "../../src/quality/index.js";
import {
  generateId,
  identitiesFilePath,
  linksFilePath,
  writeLink,
  writeMemoryFile,
} from "../../src/store/index.js";
import { snapshotDiskFiles } from "../compat/helpers.js";

const NOW = Date.UTC(2026, 11, 7, 12, 0, 0);
const DAY = 24 * 60 * 60 * 1000;
const iso = (t: number) => new Date(t).toISOString().replace(/\.\d{3}Z$/u, "Z");

let root: string;
let store: string;
let repo: string;
let clock = NOW - 60 * DAY;
const ids: Record<string, string> = {};

async function note(
  project: string,
  key: string,
  body: string,
  opts: { tags?: string[]; at?: number; writer?: string } = {},
): Promise<string> {
  clock += 60_000;
  const at = opts.at ?? clock;
  const id = generateId(at);
  ids[key] = id;
  await writeMemoryFile(store, {
    id,
    project,
    tags: opts.tags ?? [],
    writer: opts.writer ?? "codex",
    created: iso(at),
    status: "active",
    body,
  });
  return id;
}

const DUPLICATE_PAIRS: [string, string][] = [
  [
    "The deploy script builds the docker image then pushes it to the staging registry before tagging.",
    "The deploy script builds the docker image then pushes it to the staging registry before tagging it.",
  ],
  [
    "Database migrations run through the migrate command and must be reviewed by a second person before merging.",
    "Database migrations run through the migrate command and must be reviewed by a second person before merge.",
  ],
  [
    "The analytics dashboard refreshes every night at two using the cron job in the worker service.",
    "The analytics dashboard refreshes every night at two using the cron job in the worker service host.",
  ],
];

const UNRELATED = [
  "The billing service talks to the payments provider through a webhook queue.",
  "Our design system lives in a shared figma library maintained by the platform team.",
  "Customer support escalations go to the on-call rotation in the incident channel.",
  "The search feature indexes product titles and descriptions nightly.",
  "Mobile releases ship every second Thursday after QA signoff.",
  "Feature flags are stored in a yaml file under the config folder.",
  "The marketing site is a static build hosted on a CDN.",
  "Error budgets are reviewed monthly with the reliability group.",
  "Translations are managed by an external vendor with a weekly sync.",
  "The data warehouse receives event exports every hour from the pipeline.",
];

const CONTRADICTION_PAIRS: [string, string][] = [
  [
    "Install dependencies with pnpm; use pnpm for every package install in this monorepo.",
    "Use npm for package install in this monorepo, the lockfile is package-lock.",
  ],
  [
    "Always run the linter before committing frontend changes.",
    "Never run the linter before committing frontend changes, CI handles it.",
  ],
  [
    "The dev server listens on port 3000 locally.",
    "Local dev server should bind port 8080 behind the proxy.",
  ],
  [
    "Enable telemetry in the staging build so errors reach the dashboard.",
    "Disable telemetry in the staging build for privacy.",
  ],
];

const AGREEING_PAIRS: [string, string][] = [
  [
    "Use pnpm for installs in CI.",
    "pnpm install runs with frozen lockfile in CI.",
  ],
  [
    "The dev server reloads on save with hot module replacement.",
    "Hot module replacement in the dev server keeps state.",
  ],
  [
    "Always run tests before pushing.",
    "Tests run in parallel before pushing to main.",
  ],
  [
    "Never commit secrets to the repository.",
    "Secrets for the repository live in the vault.",
  ],
  [
    "Enable strict mode in the typescript config.",
    "The typescript config extends the base config with strict mode.",
  ],
  [
    "Node 22 is required for the build tooling.",
    "The build tooling uses node 22 features like require esm.",
  ],
  [
    "Timeout 30s applies to the API gateway requests.",
    "API gateway requests retry after the 30s timeout.",
  ],
  [
    "Avoid global state in the request handlers.",
    "Request handlers should avoid global state too.",
  ],
  [
    "Use vitest for unit tests in the server package.",
    "Unit tests in the server package run under vitest with coverage.",
  ],
  [
    "Prefer small pull requests that touch one area.",
    "Small pull requests get reviewed faster in this repo.",
  ],
];

const pairKey = (a: string, b: string) => [a, b].sort().join("|");

const qualityNote = (id: string, content: string, at = NOW): IndexedMemory => ({
  id,
  project: "quality-test",
  tags: [],
  writer: "codex",
  created: iso(at),
  status: "active",
  flags: [],
  content,
});

beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "memoir-quality-"));
  store = path.join(root, "store");
  repo = path.join(root, "repo");
  await fs.mkdir(path.join(store, "projects"), { recursive: true });
  await fs.mkdir(path.join(store, "review"));
  await fs.mkdir(path.join(repo, "src", "app"), { recursive: true });
  await fs.mkdir(path.join(repo, "docs"));
  await fs.writeFile(path.join(repo, "src", "app", "main.ts"), "export {};\n");
  await fs.writeFile(path.join(repo, "docs", "guide.md"), "# Guide\n");
  // A file outside the repo the traversal string would point at, if it were followed.
  await fs.mkdir(path.join(root, "etc"));

  for (const [i, [a, b]] of DUPLICATE_PAIRS.entries()) {
    await note("messy", `dup${i}a`, a);
    await note("messy", `dup${i}b`, b);
  }
  for (const [i, body] of UNRELATED.entries())
    await note("messy", `unrel${i}`, body);
  for (const [i, [a, b]] of CONTRADICTION_PAIRS.entries()) {
    await note("messy", `con${i}a`, a);
    await note("messy", `con${i}b`, b);
  }
  for (const [i, [a, b]] of AGREEING_PAIRS.entries()) {
    await note("messy", `agree${i}a`, a);
    await note("messy", `agree${i}b`, b);
  }
  await note(
    "messy",
    "missing1",
    "The old parser lived in `src/legacy/parser.ts` before the rewrite.",
  );
  await note(
    "messy",
    "missing2",
    "Bench numbers come from scripts/bench-old.mjs which prints a table.",
  );
  await note(
    "messy",
    "exists1",
    "Entry point is `src/app/main.ts` and it wires the routes.",
  );
  await note("messy", "exists2", "See docs/guide.md for the onboarding steps.");
  await note(
    "messy",
    "traversal",
    "Someone pasted ../../etc/passwd and ../../etc/hosts.txt into a ticket, plus https://example.com/docs/a.md and release 1.2.3.",
  );
  await note(
    "messy",
    "handoffOld",
    "Handoff: halfway through the importer refactor.",
    {
      tags: ["handoff"],
      at: NOW - 10 * DAY,
    },
  );
  await note(
    "messy",
    "handoffNew",
    "Handoff: importer refactor done, tests pending.",
    {
      tags: ["handoff"],
      at: NOW - 1 * DAY,
    },
  );

  // Brief freshness projects.
  for (let i = 0; i < 5; i += 1)
    await note(
      "nobrief",
      `nb${i}`,
      `${UNRELATED[i]}${i === 0 ? " Hidden​mark." : ""}`,
      {
        tags: i < 2 ? ["decision"] : ["infra"],
      },
    );
  for (let i = 0; i < 4; i += 1) await note("tiny", `tiny${i}`, UNRELATED[i]!);
  await note("outdated", "oldBrief", "Outdated brief for the project.", {
    tags: ["brief"],
    writer: "user",
    at: NOW - 30 * DAY,
  });
  for (let i = 0; i < 15; i += 1)
    await note("outdated", `out${i}`, `Outdated note ${i}.`, {
      at: NOW - 20 * DAY + i * 60_000,
    });
  for (let i = 0; i < 14; i += 1)
    await note("fresh", `fr${i}`, `Early note ${i}.`, {
      at: NOW - 10 * DAY + i * 60_000,
    });
  await note("fresh", "freshBrief", "Fresh brief for the project.", {
    tags: ["brief"],
    writer: "user",
    at: NOW - 2 * DAY,
  });
  for (let i = 0; i < 3; i += 1)
    await note("fresh", `frl${i}`, `Later note ${i}.`, {
      at: NOW - DAY + i * 60_000,
    });

  (await openIndex(store)).close();
  vi.stubEnv("MEMOIR_HOME", store);
}, 60_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  await fs.rm(root, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 100,
  });
});

async function analyzeOnDisk(options: AnalyzeOptions) {
  const index = await openIndex(store, { mode: "readonly" });
  try {
    return await analyzeIndexedProject(index, options);
  } finally {
    index.close();
  }
}

const analyze = (project: string, withRepo = true) =>
  analyzeOnDisk({
    project,
    now: NOW,
    ...(withRepo ? { repoRoot: repo } : {}),
  });

describe("memory quality analyzer", { timeout: 30_000 }, () => {
  let report: QualityReport;
  beforeAll(async () => {
    report = await analyze("messy");
  });

  it("finds all 3 near-duplicate pairs with no false clusters (recall 3/3, precision 3/3)", () => {
    const expected = DUPLICATE_PAIRS.map((_, i) =>
      pairKey(ids[`dup${i}a`]!, ids[`dup${i}b`]!),
    );
    const found = report.duplicates.map((d) => d.ids.slice().sort().join("|"));
    expect(found.sort()).toEqual(expected.sort());
    for (const d of report.duplicates) {
      expect(d.similarity).toBeGreaterThanOrEqual(0.65);
      expect(d.suggestedSupersedeIds).toHaveLength(1);
      expect(Object.keys(d.previews).sort()).toEqual(d.ids.slice().sort());
    }
    for (const [i] of DUPLICATE_PAIRS.entries())
      expect(
        report.duplicates.find((d) => d.ids.includes(ids[`dup${i}b`]!))
          ?.suggestedKeepId,
      ).toBe(ids[`dup${i}b`]);
  });

  it("finds the 4 planted contradictions and none of the 10 agreeing pairs (recall 4/4, precision 4/4)", () => {
    const expected = new Set(
      CONTRADICTION_PAIRS.map((_, i) =>
        pairKey(ids[`con${i}a`]!, ids[`con${i}b`]!),
      ),
    );
    const found = report.contradictions.map((c) => pairKey(c.idA, c.idB));
    const truePositives = found.filter((k) => expected.has(k)).length;
    const recall = truePositives / expected.size;
    const precision = found.length === 0 ? 0 : truePositives / found.length;
    expect(recall).toBeGreaterThanOrEqual(0.75);
    expect(precision).toBeGreaterThanOrEqual(0.8);
    // The bar actually reached on this fixture:
    expect({ truePositives, found: found.length }).toEqual({
      truePositives: 4,
      found: 4,
    });
    const reasons = report.contradictions.map((c) => c.reason).join("\n");
    expect(reasons).toContain("Different package manager: pnpm vs npm.");
    expect(reasons).toContain("Different port: 3000 vs 8080.");
    expect(reasons).toContain("use linter");
    expect(reasons).toContain("use telemetry");
    for (const c of report.contradictions) {
      expect(c.subject.length).toBeGreaterThan(0);
      expect(c.previewA.length).toBeGreaterThan(0);
      expect(c.previewB.length).toBeGreaterThan(0);
    }
  });

  it("treats otherwise equivalent always/never directives as contradictions, not duplicates", () => {
    const always = qualityNote(
      "N0000000000000000000000001",
      "Always run the linter before committing frontend changes to the web app.",
      NOW - 60_000,
    );
    const never = qualityNote(
      "N0000000000000000000000002",
      "Never run the linter before committing frontend changes to the web app.",
    );

    expect(findContradictions([always, never])).toHaveLength(1);
    expect(findDuplicates([always, never])).toEqual([]);

    const repeated = qualityNote(
      "N0000000000000000000000006",
      always.content,
      NOW - 30_000,
    );
    expect(findDuplicates([always, repeated])).toHaveLength(1);
  });

  it("detects brief always/never phrases without joining different contexts", () => {
    const always = qualityNote(
      "N0000000000000000000000003",
      "Always use pnpm.",
      NOW - 60_000,
    );
    const never = qualityNote("N0000000000000000000000004", "Never use pnpm.");
    const otherContext = qualityNote(
      "N0000000000000000000000005",
      "Never use pnpm in production builds.",
    );

    expect(findContradictions([always, never])).toEqual([
      expect.objectContaining({
        reason: "One note says to use pnpm, the other says not to.",
        subject: "pnpm",
      }),
    ]);
    expect(findContradictions([always, otherContext])).toEqual([]);
  });

  it("pairs rival choices but not a list of notes with one opening", () => {
    const notes = (texts: string[]) =>
      texts.map((text, i) =>
        qualityNote(`N000000000000000000000001${i}`, text, NOW - i * 1000),
      );
    expect(
      findContradictions(
        notes([
          "The backend is written in Go.",
          "The backend is written in Rust.",
        ]),
      ),
    ).toMatchObject([{ kind: "choice" }]);
    expect(
      findContradictions(
        notes(
          ["one", "two", "three", "four", "five"].map(
            (n) => `Unit tests live in ${n}.`,
          ),
        ),
      ),
    ).toEqual([]);
  });

  it("flags only notes whose referenced repo files are gone, and never follows traversal", () => {
    const missing = report.stale.filter((s) => s.reason === "missing_files");
    expect(missing.map((s) => s.id).sort()).toEqual(
      [ids.missing1!, ids.missing2!].sort(),
    );
    expect(missing.find((s) => s.id === ids.missing1)?.missingFiles).toEqual([
      "src/legacy/parser.ts",
    ]);
    expect(missing.find((s) => s.id === ids.missing2)?.missingFiles).toEqual([
      "scripts/bench-old.mjs",
    ]);
  });

  it("ignores URLs, version numbers, absolute paths and .. segments when extracting paths", () => {
    expect(
      extractFileRefs(
        "See ../../etc/passwd, ../../etc/hosts.txt, /etc/hosts.conf, https://example.com/docs/a.md, example.com/x.md, v1.2.3 and 1.2/3.4, but `src/foo/bar.ts` and ./docs/cli.md count.",
      ),
    ).toEqual(["src/foo/bar.ts", "docs/cli.md"]);
  });

  it("flags only the handoff older than 7 days", () => {
    const handoffs = report.stale.filter((s) => s.reason === "stale_handoff");
    expect(handoffs).toEqual([
      expect.objectContaining({ id: ids.handoffOld, ageDays: 10 }),
    ]);
  });

  it("skips file checks without a repo root but still reports stale handoffs", async () => {
    const noRepo = await analyze("messy", false);
    expect(noRepo.stale.map((s) => s.reason)).toEqual(["stale_handoff"]);
  });

  it("suggests a brief when there is none and enough notes, or the brief is outdated", async () => {
    const nobrief = (await analyze("nobrief")).briefSuggestion;
    expect(nobrief).toMatchObject({
      reason: "no_brief",
      notesSinceBrief: 5,
      suggestedCommand: 'memoir brief --project nobrief "..."',
    });
    expect(nobrief!.suggestedDraft.length).toBeLessThanOrEqual(1200);
    expect(nobrief!.suggestedDraft).toContain("Main topics: infra, decision.");
    expect(nobrief!.suggestedDraft).not.toContain("​");
    expect(nobrief!.suggestedDraft).toContain("Hidden\\u{200B}mark");

    expect((await analyze("tiny")).briefSuggestion).toBeNull();

    const outdated = (await analyze("outdated")).briefSuggestion;
    expect(outdated).toMatchObject({
      reason: "brief_outdated",
      notesSinceBrief: 15,
      currentBriefId: ids.oldBrief,
    });
    expect(outdated!.suggestedDraft).toContain(
      "Current brief: Outdated brief for the project.",
    );

    expect((await analyze("fresh")).briefSuggestion).toBeNull();
  });

  it("respects maxNotes", async () => {
    const capped = await analyzeOnDisk({
      project: "messy",
      now: NOW,
      maxNotes: 10,
    });
    expect(capped).toMatchObject({ scanned: 10, truncated: true });
    expect(report.truncated).toBe(false);
  });

  it("scans 2,000 notes for duplicates and contradictions in well under a second", () => {
    const vocab =
      "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda sigma omega river stone cloud ember frost grove harbor".split(
        " ",
      );
    const notes: IndexedMemory[] = Array.from({ length: 2000 }, (_, i) => ({
      id: `N${String(i).padStart(25, "0")}`,
      project: "big",
      tags: [],
      writer: "codex",
      created: iso(NOW - i * 60_000),
      status: "active",
      flags: [],
      content: `${Array.from({ length: 14 }, (_, k) => vocab[(i * 7 + k * k * 3 + (i >> k)) % vocab.length]).join(" ")} use tool${i % 40} on port ${3000 + (i % 3)}.`,
    }));
    const start = performance.now();
    findDuplicates(notes);
    findContradictions(notes);
    const elapsed = performance.now() - start;
    console.log(`2,000 note scan: ${elapsed.toFixed(1)} ms`);
    // Budget is 100 ms on a dev laptop; the assertion leaves room for slow CI.
    expect(elapsed).toBeLessThan(1_000);
  });
});

describe("memoir doctor", { timeout: 30_000 }, () => {
  const run = async (args: string[], cwd = root) => {
    const r = { out: "", err: "" };
    const code = await runDoctorCommand(args, {
      out: (t) => (r.out += t),
      err: (t) => (r.err += t),
      cwd,
      now: NOW,
    });
    return { code, ...r };
  };

  it("prints grouped findings with ids and next-step commands", async () => {
    const r = await run(["--project", "messy", "--repo", repo]);
    expect(r.code).toBe(0);
    expect(r.err).toBe("");
    for (const heading of [
      "Duplicates (3)",
      "Potential contradictions (4)",
      "Stale notes (3)",
      "Brief freshness",
    ])
      expect(r.out).toContain(heading);
    expect(r.out).toContain(`memoir delete ${ids.dup0a}`);
    expect(r.out).toContain(`${ids.missing1}  codex  `);
    expect(r.out).toContain('memoir brief --project messy "..."');
    expect(r.out).toContain("Nothing was changed.");
  });

  it("says so when a project is clean", async () => {
    expect(await run(["--project", "tiny"])).toEqual({
      code: 0,
      out: "No quality issues found.\n",
      err: "",
    });
    expect((await run(["--project", "fresh"])).out).toBe(
      "No quality issues found.\n",
    );
  });

  it("emits JSON with hidden code points escaped", async () => {
    const r = await run(["--project", "nobrief", "--json"]);
    expect(r.code).toBe(0);
    expect(r.out).not.toContain("​");
    const parsed = JSON.parse(r.out) as QualityReport;
    expect(parsed.project).toBe("nobrief");
    expect(parsed.briefSuggestion?.suggestedDraft).toContain(
      "Hidden\\u{200B}mark",
    );

    const all = JSON.parse((await run(["--all", "--json"])).out) as {
      projects: QualityReport[];
    };
    expect(all.projects).toHaveLength(5);
  });

  it("analyzes every project when none is given or detected", async () => {
    const r = await run([]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("messy: ");
    expect(r.out).toContain("nobrief: ");
    expect(r.out).not.toContain("tiny: ");
  });

  it("uses an explicit link but skips folder-name detection when identities are broken", async () => {
    const cwd = path.join(root, "tiny");
    await fs.mkdir(path.join(cwd, ".git"), { recursive: true });
    const file = identitiesFilePath(store);
    const broken = "identities: [unclosed\n";
    await fs.writeFile(file, broken);
    try {
      const unlinked = await run(["--json"], cwd);
      expect(unlinked.code).toBe(0);
      expect(JSON.parse(unlinked.out)).toHaveProperty("projects");

      await writeLink(store, cwd, "fresh");
      const linked = await run(["--json"], cwd);
      expect(linked.code).toBe(0);
      expect(JSON.parse(linked.out)).toMatchObject({ project: "fresh" });
      expect(await fs.readFile(file, "utf8")).toBe(broken);
    } finally {
      await fs.rm(file, { force: true });
      await fs.rm(linksFilePath(store), { force: true });
    }
  });

  it("rejects bad input with INVALID_INPUT", async () => {
    for (const args of [
      ["--project", "Not A Slug"],
      ["--bogus"],
      ["extra"],
      ["--project", "messy", "--all"],
      ["--project", "messy", "--repo", path.join(root, "nope")],
    ]) {
      const r = await run(args);
      expect(r.code).toBe(1);
      expect(r.out).toBe("");
      expect(r.err).toContain("[memoir] INVALID_INPUT");
    }
  });

  it("changes nothing on disk, byte for byte", async () => {
    const hash = async (file: string) =>
      createHash("sha256")
        .update(await fs.readFile(file))
        .digest("hex");
    const before = await snapshotDiskFiles(store);
    const dbBefore = await hash(indexFilePath(store));
    const repoBefore = await snapshotDiskFiles(repo);
    await run(["--project", "messy", "--repo", repo]);
    await run(["--all", "--json"]);
    await run([]);
    expect(await snapshotDiskFiles(store)).toEqual(before);
    expect(await hash(indexFilePath(store))).toBe(dbBefore);
    expect(await snapshotDiskFiles(repo)).toEqual(repoBefore);
    expect(await fs.readdir(path.join(store, "review"))).toEqual([]);
  });
});
