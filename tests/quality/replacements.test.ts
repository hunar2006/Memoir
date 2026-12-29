import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runDoctorCommand } from "../../src/cli/doctor.js";
import { openIndex } from "../../src/index/index.js";
import {
  analyzeIndexedProject,
  MAX_CONTRADICTIONS,
} from "../../src/quality/index.js";
import {
  generateId,
  memoryFilePath,
  writeMemoryFile,
} from "../../src/store/index.js";
import {
  keptPairsFilePath,
  recordKeptPair,
} from "../../src/store/kept-pairs.js";
import { qualityView } from "../../src/ui/data.js";

const reason = "Both replaced the same older note.";
const s3 = "We store photos in S3.";
const r2 = "We store photos in R2.";
const gcs = "Switch to GCS for photos.";
let store: string;
let minute = 0;

beforeEach(async () => {
  store = await fs.mkdtemp(path.join(os.tmpdir(), "memoir-pairs-"));
  vi.stubEnv("MEMOIR_HOME", store);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(store, { recursive: true, force: true, maxRetries: 5 });
});

async function note(
  body: string,
  supersedes: string[] = [],
  project = "photos",
  id = generateId(),
  tags: string[] = [],
) {
  await writeMemoryFile(store, {
    id,
    project,
    tags,
    writer: "codex",
    created: new Date(Date.UTC(2026, 11, 1, 0, minute++))
      .toISOString()
      .replace(".000", ""),
    status: "active",
    body,
    ...(supersedes.length ? { supersedes } : {}),
  });
  return id;
}

async function report(project = "photos", maxNotes?: number) {
  const index = await openIndex(store);
  try {
    await index.reconcile();
    return await analyzeIndexedProject(index, { project, maxNotes });
  } finally {
    index.close();
  }
}

async function doctor(
  err: (text: string) => void = (text: string) => {
    throw new Error(text);
  },
) {
  let output = "";
  const code = await runDoctorCommand(["--project", "photos"], {
    cwd: store,
    out: (text) => (output += text),
    err,
  });
  expect(code).toBe(0);
  return output;
}

it("finds the late GCS save after S3 changed to R2 and back, even outside the wording scan", async () => {
  const first = await note(s3);
  const second = await note(r2, [first]);
  const third = await note(s3, [second]);
  expect((await report()).contradictions).toEqual([]);
  const late = await note(gcs, [first]);
  const result = await report("photos", 1);
  expect(result.contradictions).toMatchObject([
    { idA: third, idB: late, reason, previewA: s3, previewB: gcs },
  ]);
  expect(Object.keys(result.notes).sort()).toEqual([third, late].sort());
  const output = await doctor();
  expect(output).toContain(reason);
  expect(output).toContain(third);
  expect(output).toContain(late);
  expect(output).not.toContain("(subject:");
});

it("lists each direct pair once, ahead of wording matches, even with two shared ancestors", async () => {
  const roots = [await note("Old bucket."), await note("Another bucket.")];
  const a = await note(s3, roots);
  const b = await note(r2, roots);
  // The two bodies also match the wording check.
  expect((await report()).contradictions).toMatchObject([
    { idA: a, idB: b, reason },
  ]);
  const c = await note(gcs, roots);
  for (let i = 0; i < 12; i++) await note(`Local server port ${3000 + i}.`);
  const { contradictions } = await report();
  expect(contradictions).toHaveLength(MAX_CONTRADICTIONS);
  expect(contradictions.slice(0, 3)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ idA: a, idB: b, reason }),
      expect.objectContaining({ idA: a, idB: c, reason }),
      expect.objectContaining({ idA: b, idB: c, reason }),
    ]),
  );
  expect(contradictions.slice(3).every((c) => c.kind === "value")).toBe(true);
});

it("stops at loops and finds the two current notes that reach the loop", async () => {
  const x = generateId();
  const y = generateId();
  await note("First.", [y], "photos", x);
  await note("Second.", [x], "photos", y);
  const a = await note(s3, [x]);
  const b = await note(gcs, [y]);
  expect((await report()).contradictions).toMatchObject([
    { idA: a, idB: b, reason },
  ]);
});

it("ignores links to another project, even if two notes name the same foreign id", async () => {
  const root = await note("Old bucket.");
  await note(s3, [root]);
  await note(gcs, [root], "other");
  await note("Use local storage.", [root], "other");
  expect((await report()).contradictions).toEqual([]);
  expect((await report("other")).contradictions).toEqual([]);
});

it("includes current instructions even though the wording scan excludes them", async () => {
  const root = await note("Old rule.");
  const a = await note(s3, [root], "photos", generateId(), ["instruction"]);
  const b = await note(gcs, [root], "photos", generateId(), ["instruction"]);
  expect((await report()).contradictions).toMatchObject([
    { idA: a, idB: b, reason },
  ]);
});

it("still reports conflicts when doctor cannot read Keep both choices", async () => {
  const root = await note("Old bucket.");
  await note(s3, [root]);
  await note(gcs, [root]);
  await report();
  const file = keptPairsFilePath(store);
  const broken = "kept: [unclosed";
  await fs.writeFile(file, broken);
  const warn = vi.fn();
  expect(await doctor(warn)).toContain(reason);
  expect(warn).toHaveBeenCalledWith(
    expect.stringContaining("Could not read Keep both choices"),
  );
  expect(await fs.readFile(file, "utf8")).toBe(broken);
});

it("hides the pair in Review and doctor after Keep both", async () => {
  const root = await note("Old bucket.");
  const a = await note(s3, [root]);
  const b = await note(gcs, [root]);
  await report();
  const review = () => qualityView(store, "photos", true);
  const before = await review();
  expect(before.reports[0]!.contradictions).toMatchObject([
    { idA: a, idB: b, reason },
  ]);
  const notes = before.duplicateNotes!;
  await recordKeptPair(store, notes[b]!.bodySha256, notes[a]!.bodySha256);
  expect((await review()).reports[0]!.contradictions).toEqual([]);
  expect(await doctor()).not.toContain(reason);
});

it.each(["delete", "replace"])("clears the pair on %s", async (action) => {
  const root = await note("Old bucket.");
  const a = await note(s3, [root]);
  const b = await note(gcs, [root]);
  expect((await report()).contradictions).toHaveLength(1);
  if (action === "delete") await fs.unlink(memoryFilePath(store, "photos", b));
  else await note(s3, [a, b]);
  expect((await report()).contradictions).toEqual([]);
});
