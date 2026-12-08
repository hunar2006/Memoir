import { describe, expect, it } from "vitest";
import { tryParseCanonicalPermissionsFast } from "../../src/permissions/fast-parse.js";
import {
  PERMISSIONS_FAILURE_CODES,
  canReadProject,
  canWriteProject,
  formatPermissionsLogLine,
  parsePermissions,
  resolveClientPermission,
  resolveReadScope,
} from "../../src/permissions/index.js";

const SPEC_EXAMPLE = `version: 1
defaults:
  read: false
  write: false
  projects: []
clients:
  workbench-all:
    read: true
    write: true
    projects: ["*"]
  workbench-scoped:
    read: true
    write: true
    projects: [alpha, beta, global]
  reader-only:
    read: true
    write: false
    projects: [alpha]
`;

describe("parsePermissions", () => {
  it.each([
    "true",
    "false",
    "yes",
    "no",
    "on",
    "off",
    "null",
    "~",
    "123",
    "01",
    "0x10",
    "1.5",
    "1e3",
    "1e-3",
    ".inf",
    ".nan",
    "2026-12-07",
  ])(
    "defers ambiguous plain scalar %s in keys and both project list forms",
    (token) => {
      expect(
        tryParseCanonicalPermissionsFast(
          SPEC_EXAMPLE.replace("reader-only:", `${token}:`),
        ),
      ).toBeNull();
      expect(
        tryParseCanonicalPermissionsFast(
          SPEC_EXAMPLE.replace("[alpha]", `[${token}]`),
        ),
      ).toBeNull();
      expect(
        tryParseCanonicalPermissionsFast(
          SPEC_EXAMPLE.replace(
            "projects: [alpha]",
            `projects:\n      - ${token}`,
          ),
        ),
      ).toBeNull();
    },
  );

  it("uses the canonical path for CRLF and quoted slugs, and defers bare CR", () => {
    const quoted = SPEC_EXAMPLE.replace(
      "[alpha]",
      '["true", "123", "2026-12-07"]',
    );
    const crlf = quoted.replaceAll("\n", "\r\n");
    expect(tryParseCanonicalPermissionsFast(crlf)).toEqual(
      parsePermissions(crlf),
    );
    expect(
      tryParseCanonicalPermissionsFast(
        quoted.replace("version: 1\n", "version: 1\r\r\n"),
      ),
    ).toBeNull();
  });

  it("parses a valid version 1 permissions file including wildcard, explicit slugs, global and defaults", () => {
    const result = parsePermissions(SPEC_EXAMPLE);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.policy.version).toBe(1);
    expect(result.policy.defaults).toEqual({
      read: false,
      write: false,
      wildcard: false,
      projects: new Set(),
    });

    const all = resolveClientPermission(result.policy, "workbench-all");
    expect(all.read).toBe(true);
    expect(all.write).toBe(true);
    expect(all.wildcard).toBe(true);
    expect(canReadProject(all, "anything")).toBe(true);
    expect(canWriteProject(all, "global")).toBe(true);
    expect(resolveReadScope(all)).toEqual({ kind: "all" });

    const scoped = resolveClientPermission(result.policy, "workbench-scoped");
    expect(canReadProject(scoped, "alpha")).toBe(true);
    expect(canReadProject(scoped, "global")).toBe(true);
    expect(canReadProject(scoped, "other")).toBe(false);
    expect(canWriteProject(scoped, "global")).toBe(true);
    expect(canWriteProject(scoped, "other")).toBe(false);
    expect(resolveReadScope(scoped)).toEqual({
      kind: "projects",
      projects: ["alpha", "beta", "global"],
    });

    const reader = resolveClientPermission(result.policy, "reader-only");
    expect(canReadProject(reader, "alpha")).toBe(true);
    expect(canReadProject(reader, "global")).toBe(false);
    expect(canWriteProject(reader, "alpha")).toBe(false);
    expect(resolveReadScope(reader)).toEqual({
      kind: "projects",
      projects: ["alpha"],
    });

    // Unlisted client uses defaults.
    const unlisted = resolveClientPermission(result.policy, "unlisted-tool");
    expect(unlisted).toBe(result.policy.defaults);
    expect(canReadProject(unlisted, "alpha")).toBe(false);
    expect(canReadProject(unlisted, "global")).toBe(false);
    expect(canWriteProject(unlisted, "alpha")).toBe(false);
    expect(resolveReadScope(unlisted)).toEqual({ kind: "none" });
  });

  it("accepts UTF-8 BOM, CRLF line endings, empty clients map, and custom defaults", () => {
    const raw =
      "\uFEFF" +
      [
        "version: 1",
        "defaults:",
        "  read: true",
        "  write: false",
        "  projects: [global]",
        "clients: {}",
      ].join("\r\n") +
      "\r\n";

    const result = parsePermissions(raw);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const fallback = resolveClientPermission(result.policy, "any-client");
    expect(canReadProject(fallback, "global")).toBe(true);
    expect(canReadProject(fallback, "other")).toBe(false);
    expect(canWriteProject(fallback, "global")).toBe(false);
    expect(resolveReadScope(fallback)).toEqual({
      kind: "projects",
      projects: ["global"],
    });
  });

  it("treats global with the exact same permission rules as any other project", () => {
    const raw = `version: 1
defaults:
  read: false
  write: false
  projects: []
clients:
  only-alpha:
    read: true
    write: true
    projects: [alpha]
  only-global:
    read: true
    write: false
    projects: [global]
`;
    const result = parsePermissions(raw);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const alpha = resolveClientPermission(result.policy, "only-alpha");
    expect(canReadProject(alpha, "global")).toBe(false);
    expect(canWriteProject(alpha, "global")).toBe(false);

    const globalOnly = resolveClientPermission(result.policy, "only-global");
    expect(canReadProject(globalOnly, "global")).toBe(true);
    expect(canReadProject(globalOnly, "alpha")).toBe(false);
    expect(canWriteProject(globalOnly, "global")).toBe(false);
  });

  it("enforces read: false and write: false even when projects is ['*']", () => {
    const raw = `version: 1
defaults:
  read: false
  write: false
  projects: ["*"]
clients:
  write-only:
    read: false
    write: true
    projects: ["*"]
  empty-projects:
    read: true
    write: true
    projects: []
`;
    const result = parsePermissions(raw);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const denied = resolveClientPermission(result.policy, "unknown");
    expect(canReadProject(denied, "alpha")).toBe(false);
    expect(canWriteProject(denied, "alpha")).toBe(false);
    expect(resolveReadScope(denied)).toEqual({ kind: "none" });

    const writeOnly = resolveClientPermission(result.policy, "write-only");
    expect(canWriteProject(writeOnly, "alpha")).toBe(true);
    expect(canReadProject(writeOnly, "alpha")).toBe(false);
    expect(resolveReadScope(writeOnly)).toEqual({ kind: "none" });

    const empty = resolveClientPermission(result.policy, "empty-projects");
    expect(canReadProject(empty, "alpha")).toBe(false);
    expect(canWriteProject(empty, "alpha")).toBe(false);
    expect(resolveReadScope(empty)).toEqual({ kind: "none" });
  });

  it.each([
    [
      "missing version",
      `defaults:\n  read: false\n  write: false\n  projects: []\nclients: {}\n`,
      PERMISSIONS_FAILURE_CODES.MISSING_FIELD,
    ],
    [
      "version 2",
      `version: 2\ndefaults:\n  read: false\n  write: false\n  projects: []\nclients: {}\n`,
      PERMISSIONS_FAILURE_CODES.INVALID_VERSION,
    ],
    [
      "string version",
      `version: "1"\ndefaults:\n  read: false\n  write: false\n  projects: []\nclients: {}\n`,
      PERMISSIONS_FAILURE_CODES.INVALID_VERSION,
    ],
    [
      "float version 1.0",
      `version: 1.0\ndefaults:\n  read: false\n  write: false\n  projects: []\nclients: {}\n`,
      PERMISSIONS_FAILURE_CODES.INVALID_VERSION,
    ],
    [
      "missing defaults",
      `version: 1\nclients: {}\n`,
      PERMISSIONS_FAILURE_CODES.MISSING_FIELD,
    ],
    [
      "null defaults",
      `version: 1\ndefaults: null\nclients: {}\n`,
      PERMISSIONS_FAILURE_CODES.INVALID_DEFAULTS,
    ],
    [
      "missing clients",
      `version: 1\ndefaults:\n  read: false\n  write: false\n  projects: []\n`,
      PERMISSIONS_FAILURE_CODES.MISSING_FIELD,
    ],
    [
      "null clients",
      `version: 1\ndefaults:\n  read: false\n  write: false\n  projects: []\nclients:\n`,
      PERMISSIONS_FAILURE_CODES.INVALID_CLIENTS,
    ],
    [
      "unknown top-level key",
      `version: 1\nextra: true\ndefaults:\n  read: false\n  write: false\n  projects: []\nclients: {}\n`,
      PERMISSIONS_FAILURE_CODES.UNKNOWN_KEY,
    ],
    [
      "unknown entry key (read_projects)",
      `version: 1\ndefaults:\n  read: false\n  write: false\n  projects: []\nclients:\n  tool-a:\n    read: true\n    write: false\n    projects: [alpha]\n    read_projects: [alpha]\n`,
      PERMISSIONS_FAILURE_CODES.UNKNOWN_KEY,
    ],
    [
      "missing read in entry",
      `version: 1\ndefaults:\n  write: false\n  projects: []\nclients: {}\n`,
      PERMISSIONS_FAILURE_CODES.MISSING_FIELD,
    ],
    [
      "missing write in entry",
      `version: 1\ndefaults:\n  read: false\n  projects: []\nclients: {}\n`,
      PERMISSIONS_FAILURE_CODES.MISSING_FIELD,
    ],
    [
      "missing projects in entry",
      `version: 1\ndefaults:\n  read: false\n  write: false\nclients: {}\n`,
      PERMISSIONS_FAILURE_CODES.MISSING_FIELD,
    ],
    [
      "string boolean read",
      `version: 1\ndefaults:\n  read: "true"\n  write: false\n  projects: []\nclients: {}\n`,
      PERMISSIONS_FAILURE_CODES.INVALID_BOOLEAN,
    ],
    [
      "YAML 1.1 yes boolean",
      `version: 1\ndefaults:\n  read: yes\n  write: false\n  projects: []\nclients: {}\n`,
      PERMISSIONS_FAILURE_CODES.INVALID_BOOLEAN,
    ],
    [
      "numeric write boolean",
      `version: 1\ndefaults:\n  read: false\n  write: 1\n  projects: []\nclients: {}\n`,
      PERMISSIONS_FAILURE_CODES.INVALID_BOOLEAN,
    ],
    [
      "non-array projects",
      `version: 1\ndefaults:\n  read: false\n  write: false\n  projects: "*"\nclients: {}\n`,
      PERMISSIONS_FAILURE_CODES.INVALID_PROJECTS,
    ],
    [
      "wildcard mixed with slug",
      `version: 1\ndefaults:\n  read: false\n  write: false\n  projects: []\nclients:\n  tool-a:\n    read: true\n    write: false\n    projects: ["*", alpha]\n`,
      PERMISSIONS_FAILURE_CODES.INVALID_WILDCARD,
    ],
    [
      "duplicate wildcard",
      `version: 1\ndefaults:\n  read: false\n  write: false\n  projects: []\nclients:\n  tool-a:\n    read: true\n    write: false\n    projects: ["*", "*"]\n`,
      PERMISSIONS_FAILURE_CODES.INVALID_WILDCARD,
    ],
    [
      "wildcard suffix",
      `version: 1\ndefaults:\n  read: false\n  write: false\n  projects: ["alpha*"]\nclients: {}\n`,
      PERMISSIONS_FAILURE_CODES.INVALID_PROJECT_SLUG,
    ],
    [
      "uppercase slug",
      `version: 1\ndefaults:\n  read: false\n  write: false\n  projects: [Alpha]\nclients: {}\n`,
      PERMISSIONS_FAILURE_CODES.INVALID_PROJECT_SLUG,
    ],
    [
      "path traversal slug",
      `version: 1\ndefaults:\n  read: false\n  write: false\n  projects: ["../other"]\nclients: {}\n`,
      PERMISSIONS_FAILURE_CODES.INVALID_PROJECT_SLUG,
    ],
    [
      "Windows device name slug (con)",
      `version: 1\ndefaults:\n  read: false\n  write: false\n  projects: [con]\nclients: {}\n`,
      PERMISSIONS_FAILURE_CODES.INVALID_PROJECT_SLUG,
    ],
    [
      "Windows device name slug (com9)",
      `version: 1\ndefaults:\n  read: false\n  write: false\n  projects: [com9]\nclients: {}\n`,
      PERMISSIONS_FAILURE_CODES.INVALID_PROJECT_SLUG,
    ],
    [
      "Windows device name slug (lpt1)",
      `version: 1\ndefaults:\n  read: false\n  write: false\n  projects: [lpt1]\nclients: {}\n`,
      PERMISSIONS_FAILURE_CODES.INVALID_PROJECT_SLUG,
    ],
    [
      "numeric project item",
      `version: 1\ndefaults:\n  read: false\n  write: false\n  projects: [123]\nclients: {}\n`,
      PERMISSIONS_FAILURE_CODES.INVALID_PROJECT_SLUG,
    ],
    [
      "invalid client id (uppercase)",
      `version: 1\ndefaults:\n  read: false\n  write: false\n  projects: []\nclients:\n  Bad_Client:\n    read: true\n    write: false\n    projects: []\n`,
      PERMISSIONS_FAILURE_CODES.INVALID_CLIENT_ID,
    ],
    [
      "invalid client id (too long)",
      `version: 1\ndefaults:\n  read: false\n  write: false\n  projects: []\nclients:\n  ${"a".repeat(41)}:\n    read: true\n    write: false\n    projects: []\n`,
      PERMISSIONS_FAILURE_CODES.INVALID_CLIENT_ID,
    ],
    [
      "invalid client id (__proto__)",
      `version: 1\ndefaults:\n  read: false\n  write: false\n  projects: []\nclients:\n  __proto__:\n    read: true\n    write: true\n    projects: ["*"]\n`,
      PERMISSIONS_FAILURE_CODES.INVALID_CLIENT_ID,
    ],
    [
      "reserved client id (external)",
      `version: 1\ndefaults:\n  read: false\n  write: false\n  projects: []\nclients:\n  external:\n    read: true\n    write: false\n    projects: []\n`,
      PERMISSIONS_FAILURE_CODES.RESERVED_CLIENT_ID,
    ],
    [
      "reserved client id (user)",
      `version: 1\ndefaults:\n  read: false\n  write: false\n  projects: []\nclients:\n  user:\n    read: true\n    write: false\n    projects: []\n`,
      PERMISSIONS_FAILURE_CODES.RESERVED_CLIENT_ID,
    ],
    [
      "reserved client id (import-chatgpt)",
      `version: 1\ndefaults:\n  read: false\n  write: false\n  projects: []\nclients:\n  import-chatgpt:\n    read: true\n    write: false\n    projects: []\n`,
      PERMISSIONS_FAILURE_CODES.RESERVED_CLIENT_ID,
    ],
    [
      "reserved client id (import-claude)",
      `version: 1\ndefaults:\n  read: false\n  write: false\n  projects: []\nclients:\n  import-claude:\n    read: true\n    write: false\n    projects: []\n`,
      PERMISSIONS_FAILURE_CODES.RESERVED_CLIENT_ID,
    ],
    ["empty file", "", PERMISSIONS_FAILURE_CODES.NON_MAPPING_ROOT],
    ["sequence root", "- item\n", PERMISSIONS_FAILURE_CODES.NON_MAPPING_ROOT],
    [
      "YAML syntax error",
      "version: [1, 2\n",
      PERMISSIONS_FAILURE_CODES.YAML_SYNTAX_ERROR,
    ],
    [
      "multi-document YAML",
      "version: 1\ndefaults:\n  read: false\n  write: false\n  projects: []\nclients: {}\n---\nversion: 1\n",
      PERMISSIONS_FAILURE_CODES.YAML_SYNTAX_ERROR,
    ],
    [
      "duplicate top-level key",
      `version: 1\nversion: 1\ndefaults:\n  read: false\n  write: false\n  projects: []\nclients: {}\n`,
      PERMISSIONS_FAILURE_CODES.DUPLICATE_KEY,
    ],
    [
      "duplicate client key",
      `version: 1\ndefaults:\n  read: false\n  write: false\n  projects: []\nclients:\n  tool-a:\n    read: false\n    write: false\n    projects: []\n  tool-a:\n    read: true\n    write: true\n    projects: ["*"]\n`,
      PERMISSIONS_FAILURE_CODES.DUPLICATE_KEY,
    ],
    [
      "anchors and aliases",
      `version: 1\ndefaults: &base\n  read: false\n  write: false\n  projects: []\nclients:\n  tool-a: *base\n`,
      PERMISSIONS_FAILURE_CODES.ANCHOR_NOT_ALLOWED,
    ],
    [
      "explicit YAML tag",
      `version: !!int 1\ndefaults:\n  read: false\n  write: false\n  projects: []\nclients: {}\n`,
      PERMISSIONS_FAILURE_CODES.EXPLICIT_TAG_NOT_ALLOWED,
    ],
    [
      "merge key",
      `version: 1\ndefaults:\n  read: false\n  write: false\n  projects: []\nclients:\n  tool-a:\n    <<: { read: true }\n    read: false\n    write: false\n    projects: []\n`,
      PERMISSIONS_FAILURE_CODES.MERGE_KEY_NOT_ALLOWED,
    ],
  ])("rejects %s", (_label, yamlText, expectedCode) => {
    const result = parsePermissions(yamlText);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe(expectedCode);
    }
  });

  it("formats safe log lines containing only fixed codes, allowlisted fields, and numeric positions", () => {
    const fakeSecret = ["tok", "en_", "synth", "9876543210abcdef"].join("");
    const result = parsePermissions(
      `version: 1\n${fakeSecret}: true\ndefaults:\n  read: false\n  write: false\n  projects: []\nclients: {}\n`,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;

    const line = formatPermissionsLogLine(result.error);
    expect(line).toContain("permissions.yaml");
    expect(line).toContain("code=UNKNOWN_KEY");
    expect(line).not.toContain(fakeSecret);
  });
});
