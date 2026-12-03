import { describe, expect, it } from "vitest";
import {
  MEMORY_REJECTION_CODES,
  MemoryFormatError,
} from "../../../src/store/types.js";
import {
  MAX_BODY_CODE_POINTS,
  WINDOWS_DEVICE_NAMES,
  countCodePoints,
  formatCreated,
  isValidCreated,
  isValidSlug,
  isValidTag,
  isValidWriter,
  validateCreated,
  validateFlags,
  validateSlug,
  validateStatus,
  validateTags,
  validateWriter,
} from "../../../src/store/validate.js";

describe("slug validation", () => {
  it("accepts valid project slugs matching SPEC 3 item 2", () => {
    const maxLen64 = `a${"b".repeat(62)}c`;
    expect(maxLen64).toHaveLength(64);

    for (const valid of [
      "a",
      "0",
      "ab",
      "a1",
      "global",
      "palizade",
      "my-project-2",
      "con-1",
      "com0",
      "com10",
      "lpt10",
      maxLen64,
    ]) {
      expect(isValidSlug(valid)).toBe(true);
      expect(validateSlug(valid)).toBeNull();
    }
  });

  it("rejects empty, uppercase, leading/trailing hyphen, 65+ chars, dots, and slashes", () => {
    const len65 = "a".repeat(65);
    expect(len65).toHaveLength(65);

    const invalidCases: readonly [string, string][] = [
      ["empty", ""],
      ["uppercase single", "A"],
      ["uppercase mixed", "Palizade"],
      ["leading hyphen", "-project"],
      ["trailing hyphen", "project-"],
      ["single hyphen", "-"],
      ["65 chars", len65],
      ["dot", "."],
      ["double dot", ".."],
      ["dot inside", "a.b"],
      ["forward slash", "a/b"],
      ["leading forward slash", "/a"],
      ["backslash", "a\\b"],
      ["leading backslash", "\\a"],
      ["underscore", "my_project"],
      ["space", "my project"],
    ];

    for (const [label, slug] of invalidCases) {
      expect(isValidSlug(slug), `expected ${label} to be rejected`).toBe(false);
      const rejection = validateSlug(slug);
      expect(rejection, `expected ${label} to return rejection`).toMatchObject({
        code: MEMORY_REJECTION_CODES.INVALID_PROJECT,
        field: "project",
      });
      expect(rejection?.message).toBeTypeOf("string");
    }

    expect(validateSlug(123)).toMatchObject({
      code: MEMORY_REJECTION_CODES.INVALID_PROJECT,
      field: "project",
    });
  });

  it("rejects every Windows device name", () => {
    const expectedDeviceNames = [
      "con",
      "prn",
      "aux",
      "nul",
      "com1",
      "com2",
      "com3",
      "com4",
      "com5",
      "com6",
      "com7",
      "com8",
      "com9",
      "lpt1",
      "lpt2",
      "lpt3",
      "lpt4",
      "lpt5",
      "lpt6",
      "lpt7",
      "lpt8",
      "lpt9",
    ];

    expect(WINDOWS_DEVICE_NAMES.size).toBe(expectedDeviceNames.length);

    for (const deviceName of expectedDeviceNames) {
      expect(
        isValidSlug(deviceName),
        `expected device name ${deviceName} to be rejected`,
      ).toBe(false);
      const rejection = validateSlug(deviceName);
      expect(rejection).toMatchObject({
        code: MEMORY_REJECTION_CODES.RESERVED_PROJECT,
        field: "project",
      });
      expect(rejection?.message).toContain("Windows device name");
      expect(JSON.stringify(rejection)).not.toContain(deviceName);
    }
  });
});

describe("tag validation", () => {
  it("accepts 0 to 10 valid tags", () => {
    const len32 = `a${"b".repeat(31)}`;
    expect(len32).toHaveLength(32);

    expect(validateTags([])).toBeNull();
    expect(
      validateTags(["a", "0", "preference", "my-tag-1", len32]),
    ).toBeNull();
    expect(
      validateTags(Array.from({ length: 10 }, (_, i) => `tag-${i}`)),
    ).toBeNull();
  });

  it("rejects more than 10 tags or invalid tag values", () => {
    const tooMany = validateTags(
      Array.from({ length: 11 }, (_, i) => `tag-${i}`),
    );
    expect(tooMany).toMatchObject({
      code: MEMORY_REJECTION_CODES.TOO_MANY_TAGS,
      field: "tags",
    });
    expect(tooMany?.message).toContain("at most 10");

    expect(validateTags("preference")).toMatchObject({
      code: MEMORY_REJECTION_CODES.INVALID_TAGS,
      field: "tags",
    });
    expect(validateTags([123])).toMatchObject({
      code: MEMORY_REJECTION_CODES.INVALID_TAGS,
      field: "tags",
    });

    const len33 = `a${"b".repeat(32)}`;
    expect(len33).toHaveLength(33);

    for (const invalid of [
      "",
      "-leading",
      "Upper",
      "with_under",
      "a b",
      len33,
    ]) {
      expect(isValidTag(invalid)).toBe(false);
      const rejection = validateTags([invalid]);
      expect(rejection).toMatchObject({
        code: MEMORY_REJECTION_CODES.INVALID_TAGS,
        field: "tags",
      });
      if (invalid.length > 0) {
        expect(JSON.stringify(rejection)).not.toContain(invalid);
      }
    }
  });
});

describe("writer validation", () => {
  it("accepts client ids, importer ids, external, and user", () => {
    const len40 = `a${"b".repeat(39)}`;
    expect(len40).toHaveLength(40);

    for (const valid of [
      "a",
      "claude-code",
      "claude-desktop",
      "cursor",
      "codex",
      "import-chatgpt",
      "import-claude",
      "external",
      "user",
      len40,
    ]) {
      expect(isValidWriter(valid)).toBe(true);
      expect(validateWriter(valid)).toBeNull();
    }
  });

  it("rejects invalid writer ids", () => {
    const len41 = `a${"b".repeat(40)}`;
    expect(len41).toHaveLength(41);

    for (const invalid of ["", "-claude", "Claude", "a_b", "a/b", len41]) {
      expect(isValidWriter(invalid)).toBe(false);
      const rejection = validateWriter(invalid);
      expect(rejection).toMatchObject({
        code: MEMORY_REJECTION_CODES.INVALID_WRITER,
        field: "writer",
      });
      if (invalid.length > 0) {
        expect(JSON.stringify(rejection)).not.toContain(invalid);
      }
    }
    expect(validateWriter(null)).toMatchObject({
      code: MEMORY_REJECTION_CODES.INVALID_WRITER,
      field: "writer",
    });
  });
});

describe("created timestamp validation", () => {
  it("accepts valid UTC ISO 8601 timestamps with second precision and Z suffix", () => {
    for (const valid of [
      "2026-12-03T06:20:57Z",
      "2024-02-29T23:59:59Z",
      "2000-02-29T00:00:00Z",
      "1970-01-01T00:00:00Z",
    ]) {
      expect(isValidCreated(valid)).toBe(true);
      expect(validateCreated(valid)).toBeNull();
    }
  });

  it("rejects fractional seconds, offsets, invalid dates, and malformed timestamps", () => {
    for (const invalid of [
      "",
      "2026-12-03T06:20:57.000Z",
      "2026-12-03T06:20:57.123Z",
      "2026-12-03T06:20:57+00:00",
      "2026-12-03T06:20:57-05:00",
      "2026-12-03T06:20:57",
      "2026-12-03 06:20:57Z",
      "2026-12-03t06:20:57z",
      "2025-02-29T00:00:00Z",
      "1900-02-29T00:00:00Z",
      "2026-02-30T00:00:00Z",
      "2026-13-01T00:00:00Z",
      "2026-12-03T24:00:00Z",
      "2026-12-03T06:60:00Z",
      "2026-12-03T06:20:60Z",
    ]) {
      expect(isValidCreated(invalid), `expected ${invalid} to fail`).toBe(
        false,
      );
      const rejection = validateCreated(invalid);
      expect(rejection).toMatchObject({
        code: MEMORY_REJECTION_CODES.INVALID_CREATED,
        field: "created",
      });
      if (invalid.length > 0) {
        expect(JSON.stringify(rejection)).not.toContain(invalid);
      }
    }

    expect(validateCreated(new Date())).toMatchObject({
      code: MEMORY_REJECTION_CODES.INVALID_CREATED,
      field: "created",
    });
  });

  it("formats a Date to UTC second precision with Z suffix", () => {
    const formatted = formatCreated(new Date("2026-12-03T06:20:57.987Z"));
    expect(formatted).toBe("2026-12-03T06:20:57Z");
    expect(isValidCreated(formatted)).toBe(true);

    for (const invalidDate of [
      new Date("not-a-date"),
      new Date(Date.UTC(10_000, 0, 1)),
    ]) {
      let thrown: unknown;
      try {
        formatCreated(invalidDate);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(MemoryFormatError);
      const err = thrown as MemoryFormatError;
      expect(err.code).toBe(MEMORY_REJECTION_CODES.INVALID_CREATED);
      expect(err.field).toBe("created");
      expect(err.rejection).toMatchObject({
        code: MEMORY_REJECTION_CODES.INVALID_CREATED,
        field: "created",
      });
    }
  });
});

describe("status and flags validation", () => {
  it("accepts only active, flagged, and review statuses", () => {
    expect(validateStatus("active")).toBeNull();
    expect(validateStatus("flagged")).toBeNull();
    expect(validateStatus("review")).toBeNull();

    const archived = validateStatus("archived");
    expect(archived).toMatchObject({
      code: MEMORY_REJECTION_CODES.INVALID_STATUS,
      field: "status",
    });
    expect(JSON.stringify(archived)).not.toContain("archived");

    expect(validateStatus("")).toMatchObject({
      code: MEMORY_REJECTION_CODES.INVALID_STATUS,
      field: "status",
    });
    expect(validateStatus(1)).toMatchObject({
      code: MEMORY_REJECTION_CODES.INVALID_STATUS,
      field: "status",
    });
  });

  it("allows flags only for flagged or review as a string array", () => {
    expect(validateFlags(undefined, "active")).toBeNull();
    expect(validateFlags(["approval-bypass"], "active")).toMatchObject({
      code: MEMORY_REJECTION_CODES.FLAGS_NOT_ALLOWED,
      field: "flags",
    });
    expect(validateFlags([], "active")).toMatchObject({
      code: MEMORY_REJECTION_CODES.FLAGS_NOT_ALLOWED,
      field: "flags",
    });

    expect(validateFlags(["approval-bypass"], "flagged")).toBeNull();
    expect(
      validateFlags(["ignore-instructions", "hidden_unicode"], "review"),
    ).toBeNull();
    expect(validateFlags(undefined, "flagged")).toBeNull();
    expect(validateFlags("approval-bypass", "flagged")).toMatchObject({
      code: MEMORY_REJECTION_CODES.INVALID_FLAGS,
      field: "flags",
    });
    expect(validateFlags([""], "flagged")).toMatchObject({
      code: MEMORY_REJECTION_CODES.INVALID_FLAGS,
      field: "flags",
    });
    expect(validateFlags([42], "review")).toMatchObject({
      code: MEMORY_REJECTION_CODES.INVALID_FLAGS,
      field: "flags",
    });
  });
});

describe("body size limit and code point counter (D-30)", () => {
  it("exports the 8,000 code point limit", () => {
    expect(MAX_BODY_CODE_POINTS).toBe(8_000);
  });

  it("counts Unicode code points accurately for supplementary characters and CRLF as received", () => {
    expect(countCodePoints("")).toBe(0);
    expect(countCodePoints("hello")).toBe(5);

    const rocket = "🚀";
    expect(rocket.length).toBe(2);
    expect(countCodePoints(rocket)).toBe(1);

    const crlf = "a\r\nb";
    expect(crlf.length).toBe(4);
    expect(countCodePoints(crlf)).toBe(4);

    const mixed = "a🚀\r\nb😀";
    expect(mixed.length).toBe(8);
    expect(countCodePoints(mixed)).toBe(6);

    const atLimit = "😀".repeat(MAX_BODY_CODE_POINTS);
    expect(atLimit.length).toBe(16_000);
    expect(countCodePoints(atLimit)).toBe(MAX_BODY_CODE_POINTS);
  });
});
