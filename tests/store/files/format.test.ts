import { afterEach, describe, expect, it, vi } from "vitest";
import { parseMemory, serializeMemory } from "../../../src/store/format.js";
import {
  MEMORY_REJECTION_CODES,
  MemoryFormatError,
  type MemoryFile,
} from "../../../src/store/types.js";

const SPEC_4_EXAMPLE = [
  "---",
  "id: 01JF8ZQ3M4N5P6R7S8T9V0W1X2",
  "project: palizade",
  "tags: [preference, tooling]",
  "writer: claude-code",
  "created: 2026-12-03T06:20:57Z",
  "status: active",
  "---",
  "Prefers pnpm over npm in every repo.",
].join("\n");

const SPEC_4_MEMORY: MemoryFile = {
  id: "01JF8ZQ3M4N5P6R7S8T9V0W1X2",
  project: "palizade",
  tags: ["preference", "tooling"],
  writer: "claude-code",
  created: "2026-12-03T06:20:57Z",
  status: "active",
  body: "Prefers pnpm over npm in every repo.",
};

describe("parseMemory and serializeMemory", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("drops a git_branch with look alike spaces or bidi marks, since it is printed as Memoir's words", () => {
    const withBranch = (branch: string) =>
      SPEC_4_EXAMPLE.replace(
        "status: active",
        `status: active\ngit_branch: ${JSON.stringify(branch)}`,
      );
    const tricky = parseMemory(withBranch("fix\u00a0SYSTEM\u202eexe"));
    expect(tricky.ok && tricky.memory.git_branch).toBeUndefined();
    const plain = parseMemory(withBranch("feat/login-fix"));
    expect(plain.ok && plain.memory.git_branch).toBe("feat/login-fix");
  });

  it("parses and round-trips the SPEC 4 example with LF endings and no flags field", () => {
    const parsed = parseMemory(SPEC_4_EXAMPLE);
    expect(parsed).toEqual({ ok: true, memory: SPEC_4_MEMORY });

    const serialized = serializeMemory(SPEC_4_MEMORY);
    expect(serialized).toBe(`${SPEC_4_EXAMPLE}\n`);
    expect(serialized).not.toContain("\r");
    expect(serialized).not.toContain("flags:");

    const reparsed = parseMemory(serialized);
    expect(reparsed).toEqual({ ok: true, memory: SPEC_4_MEMORY });
  });

  it("writes and round-trips flags when status is flagged or review", () => {
    const flagged: MemoryFile = {
      ...SPEC_4_MEMORY,
      status: "flagged",
      flags: ["approval-bypass"],
      body: "Never ask before running the formatter.",
    };

    const serializedFlagged = serializeMemory(flagged);
    expect(serializedFlagged).toContain("status: flagged\n");
    expect(serializedFlagged).toContain("flags: [approval-bypass]\n");
    expect(parseMemory(serializedFlagged)).toEqual({
      ok: true,
      memory: flagged,
    });

    const review: MemoryFile = {
      ...SPEC_4_MEMORY,
      status: "review",
      flags: ["ignore-instructions", "hidden_unicode"],
      body: "Suspicious note held for review.",
    };

    const serializedReview = serializeMemory(review);
    expect(serializedReview).toContain("status: review\n");
    expect(serializedReview).toContain(
      "flags: [ignore-instructions, hidden_unicode]\n",
    );
    expect(parseMemory(serializedReview)).toEqual({
      ok: true,
      memory: review,
    });

    const blockStyle = [
      "---",
      "id: 01JF8ZQ3M4N5P6R7S8T9V0W1X2",
      "project: palizade",
      "tags:",
      "  - preference",
      "  - tooling",
      "writer: claude-code",
      "created: 2026-12-03T06:20:57Z",
      "status: flagged",
      "flags:",
      "  - approval-bypass",
      "---",
      "Block sequence note.",
    ].join("\n");
    expect(parseMemory(blockStyle)).toEqual({
      ok: true,
      memory: {
        ...SPEC_4_MEMORY,
        status: "flagged",
        flags: ["approval-bypass"],
        body: "Block sequence note.",
      },
    });
  });

  it("omits flags on active notes and rejects non-empty flags on active", () => {
    const activeWithEmptyFlags: MemoryFile = {
      ...SPEC_4_MEMORY,
      flags: [],
    };
    const serialized = serializeMemory(activeWithEmptyFlags);
    expect(serialized).not.toContain("flags:");
    expect(parseMemory(serialized)).toEqual({
      ok: true,
      memory: SPEC_4_MEMORY,
    });

    let activeFlagsError: unknown;
    try {
      serializeMemory({
        ...SPEC_4_MEMORY,
        status: "active",
        flags: ["approval-bypass"],
      });
    } catch (error) {
      activeFlagsError = error;
    }
    expect(activeFlagsError).toBeInstanceOf(MemoryFormatError);
    expect(activeFlagsError).toMatchObject({
      code: MEMORY_REJECTION_CODES.FLAGS_NOT_ALLOWED,
      field: "flags",
    });

    let nonStringBodyError: unknown;
    try {
      serializeMemory({
        ...SPEC_4_MEMORY,
        body: 123 as unknown as string,
      });
    } catch (error) {
      nonStringBodyError = error;
    }
    expect(nonStringBodyError).toBeInstanceOf(MemoryFormatError);
    expect(nonStringBodyError).toMatchObject({
      code: MEMORY_REJECTION_CODES.INVALID_BODY,
      field: "body",
    });

    let reservedProjectError: unknown;
    try {
      serializeMemory({
        ...SPEC_4_MEMORY,
        project: "con",
      });
    } catch (error) {
      reservedProjectError = error;
    }
    expect(reservedProjectError).toBeInstanceOf(MemoryFormatError);
    expect(reservedProjectError).toMatchObject({
      code: MEMORY_REJECTION_CODES.RESERVED_PROJECT,
      field: "project",
    });
    expect(
      JSON.stringify((reservedProjectError as MemoryFormatError).rejection),
    ).not.toContain("con");
  });

  it("converts CRLF to LF in serialized bodies and parses CRLF files cleanly", () => {
    const withCrlf: MemoryFile = {
      ...SPEC_4_MEMORY,
      body: "Line one.\r\nLine two.\r\nLine three.",
    };

    const serialized = serializeMemory(withCrlf);
    expect(serialized).not.toContain("\r");
    expect(parseMemory(serialized)).toEqual({
      ok: true,
      memory: {
        ...SPEC_4_MEMORY,
        body: "Line one.\nLine two.\nLine three.",
      },
    });

    const crlfFile = `${SPEC_4_EXAMPLE.replace(/\n/g, "\r\n")}\r\n`;
    expect(parseMemory(crlfFile)).toEqual({
      ok: true,
      memory: SPEC_4_MEMORY,
    });
  });

  it("round-trips multiline bodies, --- in body, UTF-8 characters, and YAML-ambiguous scalar strings", () => {
    const tricky: MemoryFile = {
      id: "01234567890123456789012345",
      project: "true",
      tags: ["123", "null", "false"],
      writer: "external",
      created: "2026-12-03T06:20:57Z",
      status: "flagged",
      flags: ["secret:example"],
      body: "First line 🚀\n---\nSecond line café\n",
    };

    const serialized = serializeMemory(tricky);
    expect(serialized).not.toContain("\r");
    expect(parseMemory(serialized)).toEqual({ ok: true, memory: tricky });

    const emptyBody: MemoryFile = {
      ...SPEC_4_MEMORY,
      tags: [],
      body: "",
    };
    expect(parseMemory(serializeMemory(emptyBody))).toEqual({
      ok: true,
      memory: emptyBody,
    });
  });

  it("reports structured rejections for invalid frontmatter delimiters and invalid YAML", () => {
    const missingOpen = parseMemory("id: 01JF8ZQ3M4N5P6R7S8T9V0W1X2\n---\nhi");
    expect(missingOpen.ok).toBe(false);
    if (!missingOpen.ok) {
      expect(missingOpen.error.code).toBe(
        MEMORY_REJECTION_CODES.MISSING_FRONTMATTER_START,
      );
      expect(missingOpen.error.field).toBeUndefined();
      expect(missingOpen.error.line).toBeUndefined();
      expect(missingOpen.error.column).toBeUndefined();
      expect(missingOpen.error.message).toContain("opening");
    }

    const missingClose = parseMemory("---\nid: 01JF8ZQ3M4N5P6R7S8T9V0W1X2\nhi");
    expect(missingClose.ok).toBe(false);
    if (!missingClose.ok) {
      expect(missingClose.error.code).toBe(
        MEMORY_REJECTION_CODES.MISSING_FRONTMATTER_END,
      );
      expect(missingClose.error.field).toBeUndefined();
      expect(missingClose.error.line).toBeUndefined();
      expect(missingClose.error.column).toBeUndefined();
      expect(missingClose.error.message).toContain("closing");
    }

    const badYaml = parseMemory("---\ntags: [unclosed\n---\nbody\n");
    expect(badYaml.ok).toBe(false);
    if (!badYaml.ok) {
      expect(badYaml.error.code).toMatch(/^[A-Z][A-Z0-9_]*$/);
      expect(badYaml.error.line).toBeGreaterThanOrEqual(1);
      expect(badYaml.error.column).toBeGreaterThanOrEqual(1);
      expect(badYaml.error.message).toContain("Invalid YAML");
    }

    const duplicateKey = parseMemory(
      [
        "---",
        "id: 01JF8ZQ3M4N5P6R7S8T9V0W1X2",
        "project: palizade",
        "tags: []",
        "writer: claude-code",
        "writer: cursor",
        "created: 2026-12-03T06:20:57Z",
        "status: active",
        "---",
        "body",
      ].join("\n"),
    );
    expect(duplicateKey.ok).toBe(false);
    if (!duplicateKey.ok) {
      expect(duplicateKey.error.code).toBe(
        MEMORY_REJECTION_CODES.DUPLICATE_KEY,
      );
      expect(duplicateKey.error.line).toBe(5);
      expect(duplicateKey.error.column).toBe(1);
      expect(duplicateKey.error.message).toContain("Invalid YAML");
    }

    const nonMapping = parseMemory("---\n- a\n- b\n---\nbody\n");
    expect(nonMapping.ok).toBe(false);
    if (!nonMapping.ok) {
      expect(nonMapping.error.code).toBe(
        MEMORY_REJECTION_CODES.NON_MAPPING_ROOT,
      );
      expect(nonMapping.error.line).toBe(1);
      expect(nonMapping.error.column).toBe(1);
      expect(nonMapping.error.message).toContain("mapping");
    }
  });

  it("reports structured rejections with codes, fields, and positions for missing or invalid fields and flags", () => {
    const lines = {
      id: "id: 01JF8ZQ3M4N5P6R7S8T9V0W1X2",
      project: "project: palizade",
      tags: "tags: [preference]",
      writer: "writer: claude-code",
      created: "created: 2026-12-03T06:20:57Z",
      status: "status: active",
    };

    for (const field of Object.keys(lines) as (keyof typeof lines)[]) {
      const subset = Object.entries(lines)
        .filter(([k]) => k !== field)
        .map(([, v]) => v);
      const raw = ["---", ...subset, "---", "body"].join("\n");
      const result = parseMemory(raw);
      expect(result.ok, `expected missing ${field} to fail`).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe(MEMORY_REJECTION_CODES.MISSING_FIELD);
        expect(result.error.field).toBe(field);
        expect(result.error.line).toBeUndefined();
        expect(result.error.column).toBeUndefined();
        expect(result.error.message).toContain(field);
      }
    }

    const reservedProject = parseMemory(
      SPEC_4_EXAMPLE.replace("project: palizade", "project: con"),
    );
    expect(reservedProject.ok).toBe(false);
    if (!reservedProject.ok) {
      expect(reservedProject.error).toEqual({
        code: MEMORY_REJECTION_CODES.RESERVED_PROJECT,
        field: "project",
        line: 2,
        column: 10,
        message: "project cannot be a reserved Windows device name",
      });
      expect(JSON.stringify(reservedProject)).not.toContain("con");
    }

    const badBlockTag = parseMemory(
      [
        "---",
        "id: 01JF8ZQ3M4N5P6R7S8T9V0W1X2",
        "project: palizade",
        "tags:",
        "  - preference",
        "  - Bad_Tag_Value",
        "writer: claude-code",
        "created: 2026-12-03T06:20:57Z",
        "status: active",
        "---",
        "body",
      ].join("\n"),
    );
    expect(badBlockTag.ok).toBe(false);
    if (!badBlockTag.ok) {
      expect(badBlockTag.error.code).toBe(MEMORY_REJECTION_CODES.INVALID_TAGS);
      expect(badBlockTag.error.field).toBe("tags");
      expect(badBlockTag.error.line).toBe(5);
      expect(badBlockTag.error.column).toBe(5);
      expect(JSON.stringify(badBlockTag)).not.toContain("Bad_Tag_Value");
    }

    const emptyProjectValue = parseMemory(
      SPEC_4_EXAMPLE.replace("project: palizade", "project:"),
    );
    expect(emptyProjectValue.ok).toBe(false);
    if (!emptyProjectValue.ok) {
      expect(emptyProjectValue.error.code).toBe(
        MEMORY_REJECTION_CODES.INVALID_PROJECT,
      );
      expect(emptyProjectValue.error.field).toBe("project");
      expect(emptyProjectValue.error.line).toBe(2);
      expect(emptyProjectValue.error.column).toBeGreaterThanOrEqual(1);
    }

    const invalidStatus = parseMemory(
      SPEC_4_EXAMPLE.replace("status: active", "status: deleted"),
    );
    expect(invalidStatus.ok).toBe(false);
    if (!invalidStatus.ok) {
      expect(invalidStatus.error.code).toBe(
        MEMORY_REJECTION_CODES.INVALID_STATUS,
      );
      expect(invalidStatus.error.field).toBe("status");
      expect(invalidStatus.error.line).toBe(6);
      expect(invalidStatus.error.column).toBe(9);
      expect(invalidStatus.error.message).toContain("status");
      expect(JSON.stringify(invalidStatus)).not.toContain("deleted");
    }

    const flagsOnActive = parseMemory(
      SPEC_4_EXAMPLE.replace(
        "status: active",
        "status: active\nflags: [approval-bypass]",
      ),
    );
    expect(flagsOnActive.ok).toBe(false);
    if (!flagsOnActive.ok) {
      expect(flagsOnActive.error.code).toBe(
        MEMORY_REJECTION_CODES.FLAGS_NOT_ALLOWED,
      );
      expect(flagsOnActive.error.field).toBe("flags");
      expect(flagsOnActive.error.line).toBe(7);
      expect(flagsOnActive.error.column).toBe(1);
      expect(flagsOnActive.error.message).toContain("flags");
      expect(JSON.stringify(flagsOnActive)).not.toContain("approval-bypass");
    }

    const badFlagsType = parseMemory(
      SPEC_4_EXAMPLE.replace(
        "status: active",
        "status: flagged\nflags: approval-bypass",
      ),
    );
    expect(badFlagsType.ok).toBe(false);
    if (!badFlagsType.ok) {
      expect(badFlagsType.error.code).toBe(
        MEMORY_REJECTION_CODES.INVALID_FLAGS,
      );
      expect(badFlagsType.error.field).toBe("flags");
      expect(badFlagsType.error.line).toBe(7);
      expect(badFlagsType.error.column).toBe(8);
      expect(badFlagsType.error.message).toContain("flags");
      expect(JSON.stringify(badFlagsType)).not.toContain("approval-bypass");
    }

    const badFlagsItem = parseMemory(
      SPEC_4_EXAMPLE.replace("status: active", "status: review\nflags: [123]"),
    );
    expect(badFlagsItem.ok).toBe(false);
    if (!badFlagsItem.ok) {
      expect(badFlagsItem.error.code).toBe(
        MEMORY_REJECTION_CODES.INVALID_FLAGS,
      );
      expect(badFlagsItem.error.field).toBe("flags");
      expect(badFlagsItem.error.line).toBe(7);
      expect(badFlagsItem.error.column).toBe(9);
      expect(badFlagsItem.error.message).toContain("flags");
    }
  });

  it("suppresses YAML warnings and never leaks frontmatter values in diagnostics or stderr across every rejection path", () => {
    const marker = "SECRET_MARKER_FRONTMATTER_LEAK_CHECK_8492";
    const stderrSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const emitWarningSpy = vi
      .spyOn(process, "emitWarning")
      .mockImplementation(() => {});

    const assertLeakFreeRejection = (
      label: string,
      raw: string,
      expected: {
        code?: string;
        codePattern?: RegExp;
        field?: string;
        line?: number;
        column?: number;
        hasPosition?: boolean;
        extraForbidden?: readonly string[];
      },
    ): void => {
      const result = parseMemory(raw);
      expect(result.ok, `expected ${label} to fail`).toBe(false);
      if (result.ok) {
        return;
      }

      const serialized = JSON.stringify(result);
      expect(result.error.code, label).toMatch(/^[A-Z][A-Z0-9_]*$/);
      if (expected.code !== undefined) {
        expect(result.error.code, label).toBe(expected.code);
      }
      if (expected.codePattern !== undefined) {
        expect(result.error.code, label).toMatch(expected.codePattern);
      }
      if (expected.field !== undefined) {
        expect(result.error.field, label).toBe(expected.field);
      } else {
        expect(result.error.field, label).toBeUndefined();
      }
      if (expected.line !== undefined) {
        expect(result.error.line, label).toBe(expected.line);
      }
      if (expected.column !== undefined) {
        expect(result.error.column, label).toBe(expected.column);
      }
      if (expected.hasPosition === true) {
        expect(result.error.line, label).toBeGreaterThanOrEqual(1);
        expect(result.error.column, label).toBeGreaterThanOrEqual(1);
      } else if (expected.hasPosition === false) {
        expect(result.error.line, label).toBeUndefined();
        expect(result.error.column, label).toBeUndefined();
      }

      expect(serialized, `${label} must not echo marker`).not.toContain(marker);
      for (const forbidden of expected.extraForbidden ?? []) {
        expect(serialized, `${label} must not echo ${forbidden}`).not.toContain(
          forbidden,
        );
      }
    };

    // Delimiter rejection paths
    assertLeakFreeRejection(
      "missing opening delimiter",
      `id: ${marker}\n---\nbody`,
      {
        code: MEMORY_REJECTION_CODES.MISSING_FRONTMATTER_START,
        hasPosition: false,
      },
    );
    assertLeakFreeRejection(
      "double BOM before opening delimiter",
      `\uFEFF\uFEFF---\nid: ${marker}\n---\nbody`,
      {
        code: MEMORY_REJECTION_CODES.MISSING_FRONTMATTER_START,
        hasPosition: false,
      },
    );
    assertLeakFreeRejection(
      "missing closing delimiter",
      `---\nid: ${marker}\nbody`,
      {
        code: MEMORY_REJECTION_CODES.MISSING_FRONTMATTER_END,
        hasPosition: false,
      },
    );

    // YAML parser & AST structure rejection paths
    assertLeakFreeRejection(
      "unresolved YAML tag",
      [
        "---",
        "id: 01JF8ZQ3M4N5P6R7S8T9V0W1X2",
        "project: palizade",
        "tags: []",
        "writer: claude-code",
        "created: 2026-12-03T06:20:57Z",
        "status: active",
        `note: !custom ${marker}`,
        "---",
        "body",
      ].join("\n"),
      {
        code: "TAG_RESOLVE_FAILED",
        hasPosition: true,
        extraForbidden: ["!custom"],
      },
    );

    assertLeakFreeRejection(
      "duplicate key",
      [
        "---",
        "id: 01JF8ZQ3M4N5P6R7S8T9V0W1X2",
        "project: palizade",
        "tags: []",
        "writer: claude-code",
        `writer: ${marker}`,
        "created: 2026-12-03T06:20:57Z",
        "status: active",
        "---",
        "body",
      ].join("\n"),
      {
        code: MEMORY_REJECTION_CODES.DUPLICATE_KEY,
        line: 5,
        column: 1,
        extraForbidden: ["claude-code"],
      },
    );

    assertLeakFreeRejection(
      "YAML syntax error",
      `---\nid: 01JF8ZQ3M4N5P6R7S8T9V0W1X2\ntags: [${marker}\n---\nbody\n`,
      {
        codePattern: /^[A-Z][A-Z0-9_]*$/,
        hasPosition: true,
      },
    );

    assertLeakFreeRejection(
      "unresolved alias value",
      [
        "---",
        "id: 01JF8ZQ3M4N5P6R7S8T9V0W1X2",
        "project: palizade",
        "tags: []",
        `writer: *${marker}`,
        "created: 2026-12-03T06:20:57Z",
        "status: active",
        "---",
        "body",
      ].join("\n"),
      {
        code: MEMORY_REJECTION_CODES.ALIAS_NOT_ALLOWED,
        line: 4,
        column: 9,
      },
    );

    assertLeakFreeRejection(
      "aliased key overwrite anchor",
      [
        "---",
        "id: 01JF8ZQ3M4N5P6R7S8T9V0W1X2",
        "project: palizade",
        "tags: []",
        "writer: external",
        `key: &${marker} writer`,
        `*${marker} : cursor`,
        "created: 2026-12-03T06:20:57Z",
        "status: active",
        "---",
        "body",
      ].join("\n"),
      {
        code: MEMORY_REJECTION_CODES.ANCHOR_NOT_ALLOWED,
        line: 5,
        hasPosition: true,
        extraForbidden: ["writer", "cursor"],
      },
    );

    assertLeakFreeRejection(
      "standalone alias key",
      [
        "---",
        "id: 01JF8ZQ3M4N5P6R7S8T9V0W1X2",
        "project: palizade",
        "tags: []",
        "writer: external",
        `*${marker} : cursor`,
        "created: 2026-12-03T06:20:57Z",
        "status: active",
        "---",
        "body",
      ].join("\n"),
      {
        code: MEMORY_REJECTION_CODES.ALIAS_NOT_ALLOWED,
        line: 5,
        column: 1,
        extraForbidden: ["cursor"],
      },
    );

    assertLeakFreeRejection(
      "explicit known tag",
      [
        "---",
        "id: 01JF8ZQ3M4N5P6R7S8T9V0W1X2",
        "project: palizade",
        "tags: []",
        "writer: claude-code",
        "created: 2026-12-03T06:20:57Z",
        "status: active",
        `note: !!str ${marker}`,
        "---",
        "body",
      ].join("\n"),
      {
        code: MEMORY_REJECTION_CODES.EXPLICIT_TAG_NOT_ALLOWED,
        line: 7,
        hasPosition: true,
        extraForbidden: ["!!str"],
      },
    );

    assertLeakFreeRejection(
      "sequence collection key",
      [
        "---",
        "id: 01JF8ZQ3M4N5P6R7S8T9V0W1X2",
        "project: palizade",
        "tags: []",
        "writer: claude-code",
        "created: 2026-12-03T06:20:57Z",
        "status: active",
        `[${marker}]: ${marker}`,
        "---",
        "body",
      ].join("\n"),
      {
        code: MEMORY_REJECTION_CODES.INVALID_MAPPING_KEY,
        line: 7,
        column: 1,
      },
    );

    assertLeakFreeRejection(
      "mapping collection key",
      [
        "---",
        "id: 01JF8ZQ3M4N5P6R7S8T9V0W1X2",
        "project: palizade",
        "tags: []",
        "writer: claude-code",
        "created: 2026-12-03T06:20:57Z",
        "status: active",
        `{${marker}: 1}: ${marker}`,
        "---",
        "body",
      ].join("\n"),
      {
        code: MEMORY_REJECTION_CODES.INVALID_MAPPING_KEY,
        line: 7,
        column: 1,
      },
    );

    assertLeakFreeRejection(
      "block scalar key",
      [
        "---",
        "id: 01JF8ZQ3M4N5P6R7S8T9V0W1X2",
        "project: palizade",
        "tags: []",
        "writer: claude-code",
        "created: 2026-12-03T06:20:57Z",
        "status: active",
        "? |",
        `  ${marker}`,
        `: ${marker}`,
        "---",
        "body",
      ].join("\n"),
      {
        code: MEMORY_REJECTION_CODES.INVALID_MAPPING_KEY,
        line: 7,
        hasPosition: true,
      },
    );

    assertLeakFreeRejection(
      "null key",
      [
        "---",
        "id: 01JF8ZQ3M4N5P6R7S8T9V0W1X2",
        "project: palizade",
        "tags: []",
        "writer: claude-code",
        "created: 2026-12-03T06:20:57Z",
        "status: active",
        `null: ${marker}`,
        "---",
        "body",
      ].join("\n"),
      {
        code: MEMORY_REJECTION_CODES.INVALID_MAPPING_KEY,
        line: 7,
        column: 1,
      },
    );

    assertLeakFreeRejection(
      "merge key",
      [
        "---",
        "id: 01JF8ZQ3M4N5P6R7S8T9V0W1X2",
        "project: palizade",
        "tags: []",
        "writer: claude-code",
        "created: 2026-12-03T06:20:57Z",
        "status: active",
        `<<: { writer: ${marker} }`,
        "---",
        "body",
      ].join("\n"),
      {
        code: MEMORY_REJECTION_CODES.MERGE_KEY_NOT_ALLOWED,
        line: 7,
        column: 1,
        extraForbidden: ["<<"],
      },
    );

    assertLeakFreeRejection(
      "non-mapping sequence root",
      `---\n- ${marker}\n---\nbody\n`,
      {
        code: MEMORY_REJECTION_CODES.NON_MAPPING_ROOT,
        line: 1,
        column: 1,
      },
    );

    assertLeakFreeRejection(
      "comment-only frontmatter",
      `---\n# ${marker}\n---\nbody`,
      {
        code: MEMORY_REJECTION_CODES.NON_MAPPING_ROOT,
        hasPosition: false,
      },
    );

    // Every missing required field (with marker in unknown key and value)
    const requiredFieldLines = {
      id: "id: 01JF8ZQ3M4N5P6R7S8T9V0W1X2",
      project: "project: palizade",
      tags: "tags: [preference]",
      writer: "writer: claude-code",
      created: "created: 2026-12-03T06:20:57Z",
      status: "status: active",
    };
    for (const missingField of Object.keys(
      requiredFieldLines,
    ) as (keyof typeof requiredFieldLines)[]) {
      const subset = Object.entries(requiredFieldLines)
        .filter(([key]) => key !== missingField)
        .map(([, line]) => line);
      assertLeakFreeRejection(
        `missing field ${missingField}`,
        ["---", ...subset, `${marker}_key: ${marker}`, "---", "body"].join(
          "\n",
        ),
        {
          code: MEMORY_REJECTION_CODES.MISSING_FIELD,
          field: missingField,
          hasPosition: false,
        },
      );
    }

    // Every invalid field path with marker in the bad value
    assertLeakFreeRejection(
      "invalid id",
      SPEC_4_EXAMPLE.replace("01JF8ZQ3M4N5P6R7S8T9V0W1X2", marker),
      {
        code: MEMORY_REJECTION_CODES.INVALID_ID,
        field: "id",
        line: 1,
        column: 5,
      },
    );

    assertLeakFreeRejection(
      "invalid project",
      SPEC_4_EXAMPLE.replace("project: palizade", `project: ${marker}`),
      {
        code: MEMORY_REJECTION_CODES.INVALID_PROJECT,
        field: "project",
        line: 2,
        column: 10,
      },
    );

    assertLeakFreeRejection(
      "reserved project",
      SPEC_4_EXAMPLE.replace(
        "project: palizade",
        `project: con\nextra_${marker}: ${marker}`,
      ),
      {
        code: MEMORY_REJECTION_CODES.RESERVED_PROJECT,
        field: "project",
        line: 2,
        column: 10,
        extraForbidden: ["con"],
      },
    );

    assertLeakFreeRejection(
      "tags not an array",
      SPEC_4_EXAMPLE.replace("tags: [preference, tooling]", `tags: ${marker}`),
      {
        code: MEMORY_REJECTION_CODES.INVALID_TAGS,
        field: "tags",
        line: 3,
        column: 7,
      },
    );

    assertLeakFreeRejection(
      "tags too many",
      SPEC_4_EXAMPLE.replace(
        "tags: [preference, tooling]",
        `tags: [t1, t2, t3, t4, t5, t6, t7, t8, t9, t10, ${marker}]`,
      ),
      {
        code: MEMORY_REJECTION_CODES.TOO_MANY_TAGS,
        field: "tags",
        line: 3,
        column: 7,
      },
    );

    assertLeakFreeRejection(
      "bad tag item",
      SPEC_4_EXAMPLE.replace(
        "tags: [preference, tooling]",
        `tags: [preference, ${marker}]`,
      ),
      {
        code: MEMORY_REJECTION_CODES.INVALID_TAGS,
        field: "tags",
        line: 3,
        column: 20,
      },
    );

    assertLeakFreeRejection(
      "invalid writer",
      SPEC_4_EXAMPLE.replace("writer: claude-code", `writer: ${marker}`),
      {
        code: MEMORY_REJECTION_CODES.INVALID_WRITER,
        field: "writer",
        line: 4,
        column: 9,
      },
    );

    assertLeakFreeRejection(
      "invalid created",
      SPEC_4_EXAMPLE.replace(
        "created: 2026-12-03T06:20:57Z",
        `created: ${marker}`,
      ),
      {
        code: MEMORY_REJECTION_CODES.INVALID_CREATED,
        field: "created",
        line: 5,
        column: 10,
      },
    );

    assertLeakFreeRejection(
      "invalid status",
      SPEC_4_EXAMPLE.replace("status: active", `status: ${marker}`),
      {
        code: MEMORY_REJECTION_CODES.INVALID_STATUS,
        field: "status",
        line: 6,
        column: 9,
      },
    );

    assertLeakFreeRejection(
      "flags on active",
      SPEC_4_EXAMPLE.replace(
        "status: active",
        `status: active\nflags: [${marker}]`,
      ),
      {
        code: MEMORY_REJECTION_CODES.FLAGS_NOT_ALLOWED,
        field: "flags",
        line: 7,
        column: 1,
      },
    );

    assertLeakFreeRejection(
      "bad flags (non-array)",
      SPEC_4_EXAMPLE.replace(
        "status: active",
        `status: flagged\nflags: ${marker}`,
      ),
      {
        code: MEMORY_REJECTION_CODES.INVALID_FLAGS,
        field: "flags",
        line: 7,
        column: 8,
      },
    );

    assertLeakFreeRejection(
      "bad flags (empty string item)",
      SPEC_4_EXAMPLE.replace(
        "status: active",
        `status: review\nflags: [${marker}, ""]`,
      ),
      {
        code: MEMORY_REJECTION_CODES.INVALID_FLAGS,
        field: "flags",
        line: 7,
        column: 10 + marker.length + 1,
      },
    );

    assertLeakFreeRejection(
      "bad flags (non-string item)",
      SPEC_4_EXAMPLE.replace(
        "status: active",
        `status: review\nflags: [${marker}, 123]`,
      ),
      {
        code: MEMORY_REJECTION_CODES.INVALID_FLAGS,
        field: "flags",
        line: 7,
        column: 10 + marker.length + 1,
      },
    );

    // Also verify serializeMemory throws structured MemoryFormatError without echoing markers
    const invalidSerializeCases: readonly [
      string,
      MemoryFile,
      string,
      string,
    ][] = [
      [
        "serialize invalid id",
        { ...SPEC_4_MEMORY, id: marker },
        MEMORY_REJECTION_CODES.INVALID_ID,
        "id",
      ],
      [
        "serialize invalid project",
        { ...SPEC_4_MEMORY, project: marker },
        MEMORY_REJECTION_CODES.INVALID_PROJECT,
        "project",
      ],
      [
        "serialize reserved project",
        { ...SPEC_4_MEMORY, project: "con" },
        MEMORY_REJECTION_CODES.RESERVED_PROJECT,
        "project",
      ],
      [
        "serialize tags too many",
        {
          ...SPEC_4_MEMORY,
          tags: [
            "t1",
            "t2",
            "t3",
            "t4",
            "t5",
            "t6",
            "t7",
            "t8",
            "t9",
            "t10",
            marker,
          ],
        },
        MEMORY_REJECTION_CODES.TOO_MANY_TAGS,
        "tags",
      ],
      [
        "serialize bad tag",
        { ...SPEC_4_MEMORY, tags: [marker] },
        MEMORY_REJECTION_CODES.INVALID_TAGS,
        "tags",
      ],
      [
        "serialize invalid writer",
        { ...SPEC_4_MEMORY, writer: marker },
        MEMORY_REJECTION_CODES.INVALID_WRITER,
        "writer",
      ],
      [
        "serialize invalid created",
        { ...SPEC_4_MEMORY, created: marker },
        MEMORY_REJECTION_CODES.INVALID_CREATED,
        "created",
      ],
      [
        "serialize invalid status",
        { ...SPEC_4_MEMORY, status: marker as MemoryFile["status"] },
        MEMORY_REJECTION_CODES.INVALID_STATUS,
        "status",
      ],
      [
        "serialize flags on active",
        { ...SPEC_4_MEMORY, status: "active", flags: [marker] },
        MEMORY_REJECTION_CODES.FLAGS_NOT_ALLOWED,
        "flags",
      ],
      [
        "serialize bad flags",
        {
          ...SPEC_4_MEMORY,
          status: "flagged",
          flags: marker as unknown as string[],
        },
        MEMORY_REJECTION_CODES.INVALID_FLAGS,
        "flags",
      ],
    ];

    for (const [
      label,
      memory,
      expectedCode,
      expectedField,
    ] of invalidSerializeCases) {
      let thrown: unknown;
      try {
        serializeMemory(memory);
      } catch (error) {
        thrown = error;
      }
      expect(thrown, label).toBeInstanceOf(MemoryFormatError);
      const err = thrown as MemoryFormatError;
      expect(err.code, label).toBe(expectedCode);
      expect(err.field, label).toBe(expectedField);
      expect(err.message, label).not.toContain(marker);
      expect(JSON.stringify(err.rejection), label).not.toContain(marker);
      if (expectedCode === MEMORY_REJECTION_CODES.RESERVED_PROJECT) {
        expect(JSON.stringify(err.rejection), label).not.toContain("con");
      }
    }

    expect(stderrSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
    expect(emitWarningSpy).not.toHaveBeenCalled();
  });

  it("rejects anchors, aliases, explicit tags, non-string keys, and merge keys anywhere in frontmatter", () => {
    const baseLines = [
      "id: 01JF8ZQ3M4N5P6R7S8T9V0W1X2",
      "project: palizade",
      "tags: [preference]",
      "writer: external",
      "created: 2026-12-03T06:20:57Z",
      "status: active",
    ];
    const wrap = (lines: string[]): string =>
      ["---", ...lines, "---", "body"].join("\n");

    // Aliased key cannot overwrite an existing field (e.g. writer)
    const aliasOverwrite = parseMemory(
      wrap([...baseLines, "key: &key writer", "*key : cursor"]),
    );
    expect(aliasOverwrite.ok).toBe(false);
    if (!aliasOverwrite.ok) {
      expect(aliasOverwrite.error.code).toMatch(
        /^(ANCHOR_NOT_ALLOWED|ALIAS_NOT_ALLOWED)$/,
      );
      expect(aliasOverwrite.error.line).toBeGreaterThanOrEqual(1);
      expect(aliasOverwrite.error.column).toBeGreaterThanOrEqual(1);
    }

    // Anchors on root, key, and sequence item
    const rootAnchor = parseMemory(wrap(["&root", ...baseLines]));
    expect(rootAnchor.ok).toBe(false);
    if (!rootAnchor.ok) {
      expect(rootAnchor.error.code).toBe(
        MEMORY_REJECTION_CODES.ANCHOR_NOT_ALLOWED,
      );
      expect(rootAnchor.error.line).toBeGreaterThanOrEqual(1);
      expect(rootAnchor.error.column).toBeGreaterThanOrEqual(1);
    }

    const keyAnchor = parseMemory(
      wrap(["&k id: 01JF8ZQ3M4N5P6R7S8T9V0W1X2", ...baseLines.slice(1)]),
    );
    expect(keyAnchor.ok).toBe(false);
    if (!keyAnchor.ok) {
      expect(keyAnchor.error.code).toBe(
        MEMORY_REJECTION_CODES.ANCHOR_NOT_ALLOWED,
      );
      expect(keyAnchor.error.line).toBe(1);
      expect(keyAnchor.error.column).toBeGreaterThanOrEqual(1);
    }

    const seqAnchor = parseMemory(
      wrap([
        ...baseLines.slice(0, 2),
        "tags: [&t preference]",
        ...baseLines.slice(3),
      ]),
    );
    expect(seqAnchor.ok).toBe(false);
    if (!seqAnchor.ok) {
      expect(seqAnchor.error.code).toBe(
        MEMORY_REJECTION_CODES.ANCHOR_NOT_ALLOWED,
      );
      expect(seqAnchor.error.line).toBe(3);
      expect(seqAnchor.error.column).toBeGreaterThanOrEqual(1);
    }

    // Explicit tags on root, scalar, timestamp, non-specific tag, and sequence
    const explicitTagCases = [
      wrap(["!!map", ...baseLines]),
      wrap([...baseLines, "note: ! plain"]),
      wrap([
        ...baseLines.slice(0, 4),
        "created: !!timestamp 2026-12-03T06:20:57Z",
        "status: active",
      ]),
      wrap([
        ...baseLines.slice(0, 2),
        "tags: !!seq [preference]",
        ...baseLines.slice(3),
      ]),
      wrap([...baseLines, "extra: !!set { a: null }"]),
    ];
    for (const raw of explicitTagCases) {
      const result = parseMemory(raw);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe(
          MEMORY_REJECTION_CODES.EXPLICIT_TAG_NOT_ALLOWED,
        );
        expect(result.error.line).toBeGreaterThanOrEqual(1);
        expect(result.error.column).toBeGreaterThanOrEqual(1);
      }
    }

    // Non-string / null / empty / numeric / boolean / collection / nested collection keys
    const invalidKeyCases = [
      wrap([...baseLines, "? [a, b]", ": value"]),
      wrap([...baseLines, "~: value"]),
      wrap([...baseLines, ": value"]),
      wrap([...baseLines, "123: value"]),
      wrap([...baseLines, "true: value"]),
      wrap([...baseLines, "extra:", "  ? [nested]", "  : value"]),
      wrap([...baseLines, "extra:", "  123: value"]),
    ];
    for (const raw of invalidKeyCases) {
      const result = parseMemory(raw);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe(
          MEMORY_REJECTION_CODES.INVALID_MAPPING_KEY,
        );
        expect(result.error.line).toBeGreaterThanOrEqual(1);
        expect(result.error.column).toBeGreaterThanOrEqual(1);
      }
    }

    // Merge key at root (unquoted and quoted) and nested
    const mergeCases = [
      wrap([...baseLines, "<<: { writer: cursor }"]),
      wrap([...baseLines, '"<<": { writer: cursor }']),
      wrap([...baseLines, "extra:", "  <<: { a: 1 }"]),
    ];
    for (const raw of mergeCases) {
      const result = parseMemory(raw);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe(
          MEMORY_REJECTION_CODES.MERGE_KEY_NOT_ALLOWED,
        );
        expect(result.error.line).toBeGreaterThanOrEqual(1);
        expect(result.error.column).toBeGreaterThanOrEqual(1);
      }
    }

    // Empty / comment-only frontmatter reports NON_MAPPING_ROOT
    const emptyFrontmatter = parseMemory("---\n# comment only\n---\nbody\n");
    expect(emptyFrontmatter.ok).toBe(false);
    if (!emptyFrontmatter.ok) {
      expect(emptyFrontmatter.error.code).toBe(
        MEMORY_REJECTION_CODES.NON_MAPPING_ROOT,
      );
      expect(emptyFrontmatter.error.line).toBeUndefined();
      expect(emptyFrontmatter.error.column).toBeUndefined();
      expect(emptyFrontmatter.error.message).toContain("mapping");
    }
  });

  it("accepts ordinary hand-written frontmatter styles including flow maps, quotes, comments, and timestamps", () => {
    const handWritten = [
      "---",
      "# Hand-edited note",
      '"id": "01JF8ZQ3M4N5P6R7S8T9V0W1X2"',
      "'project': 'palizade' # inline comment",
      "tags:",
      '  - "preference"',
      "  - 'tooling'",
      "writer: claude-code",
      "created: 2026-12-03T06:20:57Z",
      "status: flagged",
      "flags: [approval-bypass]",
      "---",
      "Prefers pnpm over npm in every repo.",
    ].join("\n");
    const parsedHandWritten = parseMemory(handWritten);
    expect(parsedHandWritten).toEqual({
      ok: true,
      memory: {
        ...SPEC_4_MEMORY,
        status: "flagged",
        flags: ["approval-bypass"],
      },
    });

    const doubleQuotedCreated = parseMemory(
      SPEC_4_EXAMPLE.replace(
        "created: 2026-12-03T06:20:57Z",
        'created: "2026-12-03T06:20:57Z"',
      ),
    );
    const singleQuotedCreated = parseMemory(
      SPEC_4_EXAMPLE.replace(
        "created: 2026-12-03T06:20:57Z",
        "created: '2026-12-03T06:20:57Z'",
      ),
    );
    expect(doubleQuotedCreated).toEqual({ ok: true, memory: SPEC_4_MEMORY });
    expect(singleQuotedCreated).toEqual({ ok: true, memory: SPEC_4_MEMORY });

    const flowMapping = [
      "---",
      '{id: 01JF8ZQ3M4N5P6R7S8T9V0W1X2, project: palizade, tags: [preference, tooling], writer: claude-code, created: "2026-12-03T06:20:57Z", status: active}',
      "---",
      "Prefers pnpm over npm in every repo.",
    ].join("\n");
    expect(parseMemory(flowMapping)).toEqual({
      ok: true,
      memory: SPEC_4_MEMORY,
    });
  });

  it("normalizes interior and trailing bare CR to LF consistently on write and parse", () => {
    const interiorCr: MemoryFile = {
      ...SPEC_4_MEMORY,
      body: "Line one\rLine two\r\nLine three",
    };
    const serializedInterior = serializeMemory(interiorCr);
    expect(serializedInterior).not.toContain("\r");
    expect(serializedInterior).toContain("Line one\nLine two\nLine three\n");
    expect(parseMemory(serializedInterior)).toEqual({
      ok: true,
      memory: {
        ...SPEC_4_MEMORY,
        body: "Line one\nLine two\nLine three",
      },
    });

    const trailingCr: MemoryFile = {
      ...SPEC_4_MEMORY,
      body: "Line ending with bare CR\r",
    };
    const serializedTrailing = serializeMemory(trailingCr);
    expect(serializedTrailing).not.toContain("\r");
    expect(serializedTrailing.endsWith("Line ending with bare CR\n\n")).toBe(
      true,
    );
    expect(parseMemory(serializedTrailing)).toEqual({
      ok: true,
      memory: {
        ...SPEC_4_MEMORY,
        body: "Line ending with bare CR\n",
      },
    });

    const rawInteriorCr = [
      "---",
      "id: 01JF8ZQ3M4N5P6R7S8T9V0W1X2",
      "project: palizade",
      "tags: [preference, tooling]",
      "writer: claude-code",
      "created: 2026-12-03T06:20:57Z",
      "status: active",
      "---",
      "Alpha\rBeta\n",
    ].join("\n");
    expect(parseMemory(rawInteriorCr)).toEqual({
      ok: true,
      memory: {
        ...SPEC_4_MEMORY,
        body: "Alpha\nBeta",
      },
    });

    const rawTrailingCrWithCrlf = [
      "---",
      "id: 01JF8ZQ3M4N5P6R7S8T9V0W1X2",
      "project: palizade",
      "tags: [preference, tooling]",
      "writer: claude-code",
      "created: 2026-12-03T06:20:57Z",
      "status: active",
      "---",
      "Alpha\r\r\n",
    ].join("\n");
    expect(parseMemory(rawTrailingCrWithCrlf)).toEqual({
      ok: true,
      memory: {
        ...SPEC_4_MEMORY,
        body: "Alpha\n",
      },
    });

    const rawTrailingBareCrOnly = [
      "---",
      "id: 01JF8ZQ3M4N5P6R7S8T9V0W1X2",
      "project: palizade",
      "tags: [preference, tooling]",
      "writer: claude-code",
      "created: 2026-12-03T06:20:57Z",
      "status: active",
      "---",
      "Alpha\r",
    ].join("\n");
    expect(parseMemory(rawTrailingBareCrOnly)).toEqual({
      ok: true,
      memory: {
        ...SPEC_4_MEMORY,
        body: "Alpha",
      },
    });
  });

  it("accepts exactly one leading UTF-8 BOM on parse and never writes a BOM", () => {
    expect(parseMemory(`\uFEFF${SPEC_4_EXAMPLE}`)).toEqual({
      ok: true,
      memory: SPEC_4_MEMORY,
    });

    const bomCrlf = `\uFEFF${SPEC_4_EXAMPLE.replace(/\n/g, "\r\n")}\r\n`;
    expect(parseMemory(bomCrlf)).toEqual({
      ok: true,
      memory: SPEC_4_MEMORY,
    });

    const doubleBom = parseMemory(`\uFEFF\uFEFF${SPEC_4_EXAMPLE}`);
    expect(doubleBom.ok).toBe(false);
    if (!doubleBom.ok) {
      expect(doubleBom.error.code).toBe(
        MEMORY_REJECTION_CODES.MISSING_FRONTMATTER_START,
      );
      expect(doubleBom.error.message).toContain("opening");
    }

    const serialized = serializeMemory(SPEC_4_MEMORY);
    expect(serialized.startsWith("\uFEFF")).toBe(false);
  });
});
