import { describe, expect, it } from "vitest";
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
});
