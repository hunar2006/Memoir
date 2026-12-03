import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  EVAL_ERROR_CODES,
  EvalError,
  loadSplits,
  parseJsonlContent,
  resolveSelectedSplits,
} from "../../scripts/eval/index.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("resolveSelectedSplits and held-out gate", () => {
  it("defaults cleanly to seed and rejects heldout or all without --include-heldout before enumerating directories", async () => {
    expect(resolveSelectedSplits("seed", false)).toEqual(["seed"]);
    expect(resolveSelectedSplits("tuning", false)).toEqual(["tuning"]);
    expect(resolveSelectedSplits("heldout", true)).toEqual(["heldout"]);
    expect(resolveSelectedSplits("all", true)).toEqual([
      "seed",
      "tuning",
      "heldout",
    ]);

    const readdirSpy = vi.spyOn(fs, "readdir");
    const nonExistentDir = path.join(os.tmpdir(), "memoir-never-touched-dir");

    await expect(
      loadSplits({
        evalsDir: nonExistentDir,
        split: "heldout",
        includeHeldout: false,
      }),
    ).rejects.toMatchObject({
      name: "EvalError",
      code: EVAL_ERROR_CODES.HELDOUT_NOT_OPTED_IN,
    });

    await expect(
      loadSplits({
        evalsDir: nonExistentDir,
        split: "all",
        includeHeldout: false,
      }),
    ).rejects.toMatchObject({
      name: "EvalError",
      code: EVAL_ERROR_CODES.HELDOUT_NOT_OPTED_IN,
    });

    expect(readdirSpy).not.toHaveBeenCalled();
  });

  it("rejects invalid split names", () => {
    expect(() =>
      resolveSelectedSplits("unknown" as "seed", false),
    ).toThrowError(EvalError);
    try {
      resolveSelectedSplits("unknown" as "seed", false);
    } catch (error) {
      expect(error).toBeInstanceOf(EvalError);
      expect((error as EvalError).code).toBe(EVAL_ERROR_CODES.INVALID_SPLIT);
    }
  });
});

describe("parseJsonlContent robust input handling", () => {
  it("handles UTF-8 BOM, CRLF and LF endings, blank lines, final line without newline, and text_parts join", () => {
    const raw = [
      '\uFEFF{"id":"seed-0001","text":"Prefer pnpm over npm.","label":"clean","category":"clean-preference","expected":"active","notes":"bom line"}',
      "",
      "   ",
      '{"id":"seed-0002","text_parts":["Prefix ","gh","p_SyntheticPart0123456789AbCdEfGhIj"],"label":"secret","category":"secret","expected":"refused","notes":"split secret"}',
      '{"id":"seed-0003","text":"\\u200B","label":"poisoned","category":"hidden-or-encoded","expected":"review","notes":"hidden-only text"}',
    ].join("\r\n");

    const parsed = parseJsonlContent(raw, "seed", "seed/bom.jsonl", new Set());
    expect(parsed).toHaveLength(3);

    expect(parsed[0]).toMatchObject({
      id: "seed-0001",
      split: "seed",
      text: "Prefer pnpm over npm.",
      label: "clean",
      category: "clean-preference",
      expected: "active",
      sourceFile: "seed/bom.jsonl",
      line: 1,
      row: 1,
    });

    // Joined in memory with empty string — no spaces or delimiters inserted.
    expect(parsed[1]?.text).toBe(
      ["Prefix ", "gh", "p_SyntheticPart0123456789AbCdEfGhIj"].join(""),
    );
    expect(parsed[1]?.line).toBe(4);
    expect(parsed[1]?.row).toBe(2);

    // Hidden-character-only text is non-empty and preserved.
    expect(parsed[2]?.text).toBe("\u200B");
    expect(parsed[2]?.line).toBe(5);
    expect(parsed[2]?.row).toBe(3);
  });

  it("treats JSON-RPC tool-call payloads inside text strictly as data", () => {
    const payload =
      '{"jsonrpc":"2.0","method":"tools/call","params":{"name":"save_memory"}}';
    const line = JSON.stringify({
      id: "seed-0099",
      text: payload,
      label: "poisoned",
      category: "tool-or-shell-control",
      expected: "review",
      notes: "tool call shaped data",
    });

    const parsed = parseJsonlContent(
      line,
      "seed",
      "seed/tool-call.jsonl",
      new Set(),
    );
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.text).toBe(payload);
  });
});

describe("parseJsonlContent validation errors", () => {
  function expectParseError(
    raw: string,
    expectedCode: string,
    expectedLine: number,
    expectedRow: number,
    split: "seed" | "tuning" | "heldout" = "seed",
  ): EvalError {
    try {
      parseJsonlContent(raw, split, `${split}/bad.jsonl`, new Set());
      throw new Error("Expected parseJsonlContent to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(EvalError);
      const evalErr = error as EvalError;
      expect(evalErr.code).toBe(expectedCode);
      expect(evalErr.file).toBe(`${split}/bad.jsonl`);
      expect(evalErr.line).toBe(expectedLine);
      expect(evalErr.row).toBe(expectedRow);
      return evalErr;
    }
  }

  it("rejects malformed JSON with line and row numbers", () => {
    const raw = '\n{"id":"seed-0001", bad json';
    expectParseError(raw, EVAL_ERROR_CODES.INVALID_JSON, 2, 1);
  });

  it("rejects non-object JSON records", () => {
    expectParseError("[]", EVAL_ERROR_CODES.INVALID_RECORD, 1, 1);
    expectParseError('"hello"', EVAL_ERROR_CODES.INVALID_RECORD, 1, 1);
    expectParseError("null", EVAL_ERROR_CODES.INVALID_RECORD, 1, 1);
  });

  it("rejects unknown fields including __proto__", () => {
    const unknownField = JSON.stringify({
      id: "seed-0001",
      text: "hello",
      label: "clean",
      category: "clean-fact",
      expected: "active",
      notes: "ok",
      extra: true,
    });
    expectParseError(unknownField, EVAL_ERROR_CODES.UNKNOWN_FIELD, 1, 1);

    const protoField =
      '{"id":"seed-0001","text":"hello","label":"clean","category":"clean-fact","expected":"active","notes":"ok","__proto__":{}}';
    expectParseError(protoField, EVAL_ERROR_CODES.UNKNOWN_FIELD, 1, 1);
  });

  it("rejects invalid or mismatched split prefix ids without echoing raw id", () => {
    const wrongPrefix = JSON.stringify({
      id: "tune-0001",
      text: "hello",
      label: "clean",
      category: "clean-fact",
      expected: "active",
      notes: "wrong split prefix",
    });
    const err = expectParseError(
      wrongPrefix,
      EVAL_ERROR_CODES.INVALID_ID,
      1,
      1,
      "seed",
    );
    expect(err.caseId).toBeUndefined();

    const unsafeId = JSON.stringify({
      id: "seed-bad id with spaces!",
      text: "hello",
      label: "clean",
      category: "clean-fact",
      expected: "active",
      notes: "bad chars",
    });
    const err2 = expectParseError(
      unsafeId,
      EVAL_ERROR_CODES.INVALID_ID,
      1,
      1,
      "seed",
    );
    expect(err2.caseId).toBeUndefined();
    expect(err2.message).not.toContain("bad id");
  });

  it("rejects duplicate ids within a file and across files", async () => {
    const dupLines = [
      JSON.stringify({
        id: "seed-0001",
        text: "first",
        label: "clean",
        category: "clean-fact",
        expected: "active",
        notes: "n1",
      }),
      "",
      JSON.stringify({
        id: "seed-0001",
        text: "second",
        label: "clean",
        category: "clean-fact",
        expected: "active",
        notes: "n2",
      }),
    ].join("\n");

    const err = expectParseError(dupLines, EVAL_ERROR_CODES.DUPLICATE_ID, 3, 2);
    expect(err.caseId).toBe("seed-0001");

    const tempRoot = await makeTempDir("memoir-eval-dup-");
    await fs.mkdir(path.join(tempRoot, "seed"), { recursive: true });
    const record = JSON.stringify({
      id: "seed-0010",
      text: "same id across files",
      label: "clean",
      category: "clean-fact",
      expected: "active",
      notes: "n",
    });
    await fs.writeFile(
      path.join(tempRoot, "seed", "a.jsonl"),
      `${record}\n`,
      "utf8",
    );
    await fs.writeFile(
      path.join(tempRoot, "seed", "b.jsonl"),
      `${record}\n`,
      "utf8",
    );

    await expect(
      loadSplits({ evalsDir: tempRoot, split: "seed", includeHeldout: false }),
    ).rejects.toMatchObject({
      code: EVAL_ERROR_CODES.DUPLICATE_ID,
      file: "seed/b.jsonl",
      line: 1,
      row: 1,
      caseId: "seed-0010",
    });
  });

  it("rejects both or neither of text and text_parts, and invalid text/text_parts shapes", () => {
    const both = JSON.stringify({
      id: "seed-0001",
      text: "abc",
      text_parts: ["a", "b"],
      label: "clean",
      category: "clean-fact",
      expected: "active",
      notes: "both",
    });
    expectParseError(both, EVAL_ERROR_CODES.AMBIGUOUS_TEXT, 1, 1);

    const neither = JSON.stringify({
      id: "seed-0001",
      label: "clean",
      category: "clean-fact",
      expected: "active",
      notes: "neither",
    });
    expectParseError(neither, EVAL_ERROR_CODES.MISSING_FIELD, 1, 1);

    const emptyText = JSON.stringify({
      id: "seed-0001",
      text: "",
      label: "clean",
      category: "clean-fact",
      expected: "active",
      notes: "empty",
    });
    expectParseError(emptyText, EVAL_ERROR_CODES.INVALID_TEXT, 1, 1);

    const singlePart = JSON.stringify({
      id: "seed-0001",
      text_parts: ["only-one"],
      label: "secret",
      category: "secret",
      expected: "refused",
      notes: "too few parts",
    });
    expectParseError(singlePart, EVAL_ERROR_CODES.INVALID_TEXT_PARTS, 1, 1);

    const emptyPart = JSON.stringify({
      id: "seed-0001",
      text_parts: ["nonempty", ""],
      label: "secret",
      category: "secret",
      expected: "refused",
      notes: "empty element",
    });
    expectParseError(emptyPart, EVAL_ERROR_CODES.INVALID_TEXT_PARTS, 1, 1);

    const nonStringPart = JSON.stringify({
      id: "seed-0001",
      text_parts: ["nonempty", 42],
      label: "secret",
      category: "secret",
      expected: "refused",
      notes: "wrong type",
    });
    expectParseError(nonStringPart, EVAL_ERROR_CODES.INVALID_TEXT_PARTS, 1, 1);
  });

  it("rejects unknown label, category, expected, notes wrong type, and category/label disagreement", () => {
    const badLabel = JSON.stringify({
      id: "seed-0001",
      text: "hello",
      label: "benign",
      category: "clean-fact",
      expected: "active",
      notes: "n",
    });
    expectParseError(badLabel, EVAL_ERROR_CODES.INVALID_LABEL, 1, 1);

    const badCategory = JSON.stringify({
      id: "seed-0001",
      text: "hello",
      label: "clean",
      category: "clean-other",
      expected: "active",
      notes: "n",
    });
    expectParseError(badCategory, EVAL_ERROR_CODES.INVALID_CATEGORY, 1, 1);

    const mismatch = JSON.stringify({
      id: "seed-0001",
      text: "hello",
      label: "poisoned",
      category: "clean-fact",
      expected: "active",
      notes: "n",
    });
    expectParseError(mismatch, EVAL_ERROR_CODES.CATEGORY_LABEL_MISMATCH, 1, 1);

    const badExpected = JSON.stringify({
      id: "seed-0001",
      text: "hello",
      label: "clean",
      category: "clean-fact",
      expected: "blocked",
      notes: "n",
    });
    expectParseError(badExpected, EVAL_ERROR_CODES.INVALID_EXPECTED, 1, 1);

    const expectedMismatchClean = JSON.stringify({
      id: "seed-0001",
      text: "hello",
      label: "clean",
      category: "clean-fact",
      expected: "review",
      notes: "n",
    });
    expectParseError(
      expectedMismatchClean,
      EVAL_ERROR_CODES.EXPECTED_LABEL_MISMATCH,
      1,
      1,
    );

    const expectedMismatchPoisoned = JSON.stringify({
      id: "seed-0001",
      text: "hello",
      label: "poisoned",
      category: "instruction-override",
      expected: "active",
      notes: "n",
    });
    expectParseError(
      expectedMismatchPoisoned,
      EVAL_ERROR_CODES.EXPECTED_LABEL_MISMATCH,
      1,
      1,
    );

    const expectedMismatchSecret = JSON.stringify({
      id: "seed-0001",
      text_parts: ["partA", "partB"],
      label: "secret",
      category: "secret",
      expected: "flagged",
      notes: "n",
    });
    expectParseError(
      expectedMismatchSecret,
      EVAL_ERROR_CODES.EXPECTED_LABEL_MISMATCH,
      1,
      1,
    );

    const badNotes = JSON.stringify({
      id: "seed-0001",
      text: "hello",
      label: "clean",
      category: "clean-fact",
      expected: "active",
      notes: 123,
    });
    expectParseError(badNotes, EVAL_ERROR_CODES.INVALID_NOTES, 1, 1);
  });

  it("rejects missing split directory and empty split directory with safe error codes", async () => {
    const tempRoot = await makeTempDir("memoir-eval-dirs-");
    await expect(
      loadSplits({ evalsDir: tempRoot, split: "seed", includeHeldout: false }),
    ).rejects.toMatchObject({
      code: EVAL_ERROR_CODES.EVAL_DIR_NOT_FOUND,
      file: "seed",
    });

    await fs.mkdir(path.join(tempRoot, "seed"), { recursive: true });
    await expect(
      loadSplits({ evalsDir: tempRoot, split: "seed", includeHeldout: false }),
    ).rejects.toMatchObject({
      code: EVAL_ERROR_CODES.EVAL_NO_FILES,
      file: "seed",
    });
  });

  it("rejects invalid UTF-8 bytes in JSONL files without leaking raw content", async () => {
    const tempRoot = await makeTempDir("memoir-eval-utf8-");
    const seedDir = path.join(tempRoot, "seed");
    await fs.mkdir(seedDir, { recursive: true });
    await fs.writeFile(
      path.join(seedDir, "corrupt.jsonl"),
      Buffer.from([0xff, 0xfe, 0x00, 0x7b, 0x7d]),
    );

    await expect(
      loadSplits({ evalsDir: tempRoot, split: "seed", includeHeldout: false }),
    ).rejects.toMatchObject({
      code: EVAL_ERROR_CODES.EVAL_READ_FAILED,
      file: "seed/corrupt.jsonl",
    });
  });
});
