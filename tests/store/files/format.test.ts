import { afterEach, describe, expect, it, vi } from "vitest";
import { parseMemory, serializeMemory } from "../../../src/store/format.js";
import {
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

    expect(() =>
      serializeMemory({
        ...SPEC_4_MEMORY,
        status: "active",
        flags: ["approval-bypass"],
      }),
    ).toThrow(MemoryFormatError);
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

  it("reports reasons for invalid frontmatter delimiters and invalid YAML", () => {
    const missingOpen = parseMemory("id: 01JF8ZQ3M4N5P6R7S8T9V0W1X2\n---\nhi");
    expect(missingOpen.ok).toBe(false);
    if (!missingOpen.ok) {
      expect(missingOpen.reason).toContain("opening");
    }

    const missingClose = parseMemory("---\nid: 01JF8ZQ3M4N5P6R7S8T9V0W1X2\nhi");
    expect(missingClose.ok).toBe(false);
    if (!missingClose.ok) {
      expect(missingClose.reason).toContain("closing");
    }

    const badYaml = parseMemory("---\ntags: [unclosed\n---\nbody\n");
    expect(badYaml.ok).toBe(false);
    if (!badYaml.ok) {
      expect(badYaml.reason).toContain("Invalid YAML");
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
      expect(duplicateKey.reason).toContain("Invalid YAML");
    }

    const nonMapping = parseMemory("---\n- a\n- b\n---\nbody\n");
    expect(nonMapping.ok).toBe(false);
    if (!nonMapping.ok) {
      expect(nonMapping.reason).toContain("mapping");
    }
  });

  it("reports reasons for each missing or invalid required field and invalid flags", () => {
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
        expect(result.reason).toContain(field);
      }
    }

    const invalidStatus = parseMemory(
      SPEC_4_EXAMPLE.replace("status: active", "status: deleted"),
    );
    expect(invalidStatus.ok).toBe(false);
    if (!invalidStatus.ok) {
      expect(invalidStatus.reason).toContain("status");
    }

    const flagsOnActive = parseMemory(
      SPEC_4_EXAMPLE.replace(
        "status: active",
        "status: active\nflags: [approval-bypass]",
      ),
    );
    expect(flagsOnActive.ok).toBe(false);
    if (!flagsOnActive.ok) {
      expect(flagsOnActive.reason).toContain("flags");
    }

    const badFlagsType = parseMemory(
      SPEC_4_EXAMPLE.replace(
        "status: active",
        "status: flagged\nflags: approval-bypass",
      ),
    );
    expect(badFlagsType.ok).toBe(false);
    if (!badFlagsType.ok) {
      expect(badFlagsType.reason).toContain("flags");
    }

    const badFlagsItem = parseMemory(
      SPEC_4_EXAMPLE.replace("status: active", "status: review\nflags: [123]"),
    );
    expect(badFlagsItem.ok).toBe(false);
    if (!badFlagsItem.ok) {
      expect(badFlagsItem.reason).toContain("flags");
    }
  });

  it("suppresses YAML warnings and never leaks frontmatter values in diagnostics or stderr", () => {
    const marker = "SECRET_MARKER_FRONTMATTER_LEAK_CHECK_8492";
    const stderrSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const emitWarningSpy = vi
      .spyOn(process, "emitWarning")
      .mockImplementation(() => {});

    const unresolvedTag = parseMemory(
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
    );
    expect(unresolvedTag.ok).toBe(false);
    if (!unresolvedTag.ok) {
      expect(unresolvedTag.reason).toContain("TAG_RESOLVE_FAILED");
      expect(unresolvedTag.reason).toMatch(/line \d+, column \d+/);
      expect(unresolvedTag.reason).not.toContain(marker);
      expect(unresolvedTag.reason).not.toContain("!custom");
    }

    const duplicateKey = parseMemory(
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
    );
    expect(duplicateKey.ok).toBe(false);
    if (!duplicateKey.ok) {
      expect(duplicateKey.reason).toContain("DUPLICATE_KEY");
      expect(duplicateKey.reason).toMatch(/line \d+, column \d+/);
      expect(duplicateKey.reason).not.toContain(marker);
      expect(duplicateKey.reason).not.toContain("claude-code");
    }

    const syntaxError = parseMemory(
      `---\nid: 01JF8ZQ3M4N5P6R7S8T9V0W1X2\ntags: [${marker}\n---\nbody\n`,
    );
    expect(syntaxError.ok).toBe(false);
    if (!syntaxError.ok) {
      expect(syntaxError.reason).toContain("Invalid YAML frontmatter");
      expect(syntaxError.reason).toMatch(/line \d+, column \d+/);
      expect(syntaxError.reason).not.toContain(marker);
    }

    const unresolvedAlias = parseMemory(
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
    );
    expect(unresolvedAlias.ok).toBe(false);
    if (!unresolvedAlias.ok) {
      expect(unresolvedAlias.reason).toContain("ALIAS_NOT_ALLOWED");
      expect(unresolvedAlias.reason).toContain("line 4, column 9");
      expect(unresolvedAlias.reason).not.toContain(marker);
    }

    const aliasedKeyOverwrite = parseMemory(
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
    );
    expect(aliasedKeyOverwrite.ok).toBe(false);
    if (!aliasedKeyOverwrite.ok) {
      expect(aliasedKeyOverwrite.reason).toContain("ANCHOR_NOT_ALLOWED");
      expect(aliasedKeyOverwrite.reason).toMatch(/line 5, column \d+/);
      expect(aliasedKeyOverwrite.reason).not.toContain(marker);
      expect(aliasedKeyOverwrite.reason).not.toContain("writer");
      expect(aliasedKeyOverwrite.reason).not.toContain("cursor");
    }

    const standaloneAliasKey = parseMemory(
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
    );
    expect(standaloneAliasKey.ok).toBe(false);
    if (!standaloneAliasKey.ok) {
      expect(standaloneAliasKey.reason).toContain("ALIAS_NOT_ALLOWED");
      expect(standaloneAliasKey.reason).toContain("line 5, column 1");
      expect(standaloneAliasKey.reason).not.toContain(marker);
      expect(standaloneAliasKey.reason).not.toContain("cursor");
    }

    const explicitKnownTag = parseMemory(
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
    );
    expect(explicitKnownTag.ok).toBe(false);
    if (!explicitKnownTag.ok) {
      expect(explicitKnownTag.reason).toContain("EXPLICIT_TAG_NOT_ALLOWED");
      expect(explicitKnownTag.reason).toMatch(/line 7, column \d+/);
      expect(explicitKnownTag.reason).not.toContain(marker);
      expect(explicitKnownTag.reason).not.toContain("!!str");
    }

    const collectionKey = parseMemory(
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
    );
    expect(collectionKey.ok).toBe(false);
    if (!collectionKey.ok) {
      expect(collectionKey.reason).toContain("INVALID_MAPPING_KEY");
      expect(collectionKey.reason).toContain("line 7, column 1");
      expect(collectionKey.reason).not.toContain(marker);
    }

    const mapKey = parseMemory(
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
    );
    expect(mapKey.ok).toBe(false);
    if (!mapKey.ok) {
      expect(mapKey.reason).toContain("INVALID_MAPPING_KEY");
      expect(mapKey.reason).toContain("line 7, column 1");
      expect(mapKey.reason).not.toContain(marker);
    }

    const blockScalarKey = parseMemory(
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
    );
    expect(blockScalarKey.ok).toBe(false);
    if (!blockScalarKey.ok) {
      expect(blockScalarKey.reason).toContain("INVALID_MAPPING_KEY");
      expect(blockScalarKey.reason).toMatch(/line 7, column \d+/);
      expect(blockScalarKey.reason).not.toContain(marker);
    }

    const nullKey = parseMemory(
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
    );
    expect(nullKey.ok).toBe(false);
    if (!nullKey.ok) {
      expect(nullKey.reason).toContain("INVALID_MAPPING_KEY");
      expect(nullKey.reason).toContain("line 7, column 1");
      expect(nullKey.reason).not.toContain(marker);
    }

    const mergeKey = parseMemory(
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
    );
    expect(mergeKey.ok).toBe(false);
    if (!mergeKey.ok) {
      expect(mergeKey.reason).toContain("MERGE_KEY_NOT_ALLOWED");
      expect(mergeKey.reason).toContain("line 7, column 1");
      expect(mergeKey.reason).not.toContain(marker);
      expect(mergeKey.reason).not.toContain("<<");
    }

    const nonMappingWithMarker = parseMemory(`---\n- ${marker}\n---\nbody\n`);
    expect(nonMappingWithMarker.ok).toBe(false);
    if (!nonMappingWithMarker.ok) {
      expect(nonMappingWithMarker.reason).toContain("mapping");
      expect(nonMappingWithMarker.reason).toContain("NON_MAPPING_ROOT");
      expect(nonMappingWithMarker.reason).toContain("line 1, column 1");
      expect(nonMappingWithMarker.reason).not.toContain(marker);
    }

    const extraRejectionInputs = [
      `id: ${marker}\n---\nbody`,
      `---\nid: ${marker}\nbody`,
      `\uFEFF\uFEFF---\nid: ${marker}\n---\nbody`,
      `---\n# ${marker}\n---\nbody`,
      SPEC_4_EXAMPLE.replace("01JF8ZQ3M4N5P6R7S8T9V0W1X2", marker),
      SPEC_4_EXAMPLE.replace("project: palizade", `project: ${marker}`),
      SPEC_4_EXAMPLE.replace(
        "tags: [preference, tooling]",
        `tags: [${marker}]`,
      ),
      SPEC_4_EXAMPLE.replace("writer: claude-code", `writer: ${marker}`),
      SPEC_4_EXAMPLE.replace(
        "created: 2026-12-03T06:20:57Z",
        `created: ${marker}`,
      ),
      SPEC_4_EXAMPLE.replace("status: active", `status: ${marker}`),
      SPEC_4_EXAMPLE.replace(
        "status: active",
        `status: active\nflags: [${marker}]`,
      ),
      SPEC_4_EXAMPLE.replace(
        "status: active",
        `status: flagged\nflags: ${marker}`,
      ),
    ];
    for (const raw of extraRejectionInputs) {
      const result = parseMemory(raw);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).not.toContain(marker);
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
      expect(aliasOverwrite.reason).toMatch(
        /(ANCHOR_NOT_ALLOWED|ALIAS_NOT_ALLOWED)/,
      );
      expect(aliasOverwrite.reason).toMatch(/line \d+, column \d+/);
    }

    // Anchors on root, key, and sequence item
    const rootAnchor = parseMemory(wrap(["&root", ...baseLines]));
    expect(rootAnchor.ok).toBe(false);
    if (!rootAnchor.ok) {
      expect(rootAnchor.reason).toContain("ANCHOR_NOT_ALLOWED");
      expect(rootAnchor.reason).toMatch(/line \d+, column \d+/);
    }

    const keyAnchor = parseMemory(
      wrap(["&k id: 01JF8ZQ3M4N5P6R7S8T9V0W1X2", ...baseLines.slice(1)]),
    );
    expect(keyAnchor.ok).toBe(false);
    if (!keyAnchor.ok) {
      expect(keyAnchor.reason).toContain("ANCHOR_NOT_ALLOWED");
      expect(keyAnchor.reason).toMatch(/line 1, column \d+/);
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
      expect(seqAnchor.reason).toContain("ANCHOR_NOT_ALLOWED");
      expect(seqAnchor.reason).toMatch(/line 3, column \d+/);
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
        expect(result.reason).toContain("EXPLICIT_TAG_NOT_ALLOWED");
        expect(result.reason).toMatch(/line \d+, column \d+/);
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
        expect(result.reason).toContain("INVALID_MAPPING_KEY");
        expect(result.reason).toMatch(/line \d+, column \d+/);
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
        expect(result.reason).toContain("MERGE_KEY_NOT_ALLOWED");
        expect(result.reason).toMatch(/line \d+, column \d+/);
      }
    }

    // Empty / comment-only frontmatter reports NON_MAPPING_ROOT
    const emptyFrontmatter = parseMemory("---\n# comment only\n---\nbody\n");
    expect(emptyFrontmatter.ok).toBe(false);
    if (!emptyFrontmatter.ok) {
      expect(emptyFrontmatter.reason).toContain("mapping");
      expect(emptyFrontmatter.reason).toContain("NON_MAPPING_ROOT");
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
      expect(doubleBom.reason).toContain("opening");
    }

    const serialized = serializeMemory(SPEC_4_MEMORY);
    expect(serialized.startsWith("\uFEFF")).toBe(false);
  });
});
