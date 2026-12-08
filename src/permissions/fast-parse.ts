import { isValidSlug, WRITER_PATTERN } from "../store/validate.js";
import {
  PERMISSIONS_VERSION,
  RESERVED_CLIENT_IDS,
  type ClientPermission,
  type ParsePermissionsResult,
} from "./types.js";

const ASCII_SAFE_PATTERN = /^[\x20-\x7e\r\n]*$/u;
const FORBIDDEN_YAML_TOKENS = /[\t&{}|>!'\\]|<<|^(?:---|\.\.\.)(?:\s|$)/mu;
// Non-string YAML scalars that also fit the lowercase slug or client ID grammar.
const AMBIGUOUS_PLAIN_SCALAR =
  /^(?:true|false|y|n|yes|no|on|off|null|\d+(?:e-?\d+)?|0(?:x[0-9a-f]+|o[0-7]+|b[01]+)|\d{4}-\d{2}-\d{2})$/u;

interface ParsedProjectsList {
  readonly wildcard: boolean;
  readonly projects: ReadonlySet<string>;
}

function parseProjectItem(rawToken: string): string | null {
  const token = rawToken.trim();
  if (token === '"*"') return "*";
  if (token.startsWith('"') && token.endsWith('"') && token.length >= 2) {
    const inner = token.slice(1, -1);
    if (inner.includes('"') || inner.includes("#")) return null;
    return isValidSlug(inner) ? inner : null;
  }
  if (token.includes('"') || token.includes("#") || token.includes("*")) {
    return null;
  }
  return isValidSlug(token) && !AMBIGUOUS_PLAIN_SCALAR.test(token)
    ? token
    : null;
}

function parseInlineProjects(rawValue: string): ParsedProjectsList | null {
  const value = rawValue.trim();
  if (!value.startsWith("[") || !value.endsWith("]")) return null;
  const inner = value.slice(1, -1).trim();
  if (inner === "") {
    return { wildcard: false, projects: new Set<string>() };
  }
  const parts = inner.split(",");
  let wildcard = false;
  const projects = new Set<string>();
  for (const part of parts) {
    const item = parseProjectItem(part);
    if (item === null) return null;
    if (item === "*") {
      if (parts.length !== 1) return null;
      wildcard = true;
    } else {
      projects.add(item);
    }
  }
  return { wildcard, projects };
}

function parseEntryBlock(
  lines: readonly string[],
  startIndex: number,
  fieldIndent: number,
): { readonly entry: ClientPermission; readonly nextIndex: number } | null {
  const seenKeys = new Set<string>();
  let readVal: boolean | undefined;
  let writeVal: boolean | undefined;
  let projectsVal: ParsedProjectsList | undefined;
  let writeProjectsVal: ParsedProjectsList | undefined;

  let i = startIndex;
  while (i < lines.length) {
    const raw = lines[i]!;
    const trimmed = raw.trim();
    if (trimmed === "" || trimmed.startsWith("#")) {
      i += 1;
      continue;
    }
    const indent = raw.length - raw.trimStart().length;
    if (indent < fieldIndent) break;
    if (indent !== fieldIndent) return null;
    if (trimmed.includes("#")) return null;

    const colon = trimmed.indexOf(":");
    if (colon <= 0) return null;
    const key = trimmed.slice(0, colon);
    const afterColon = trimmed.slice(colon + 1);
    if (afterColon !== "" && afterColon[0] !== " " && afterColon[0] !== "\t") {
      return null;
    }
    const rest = afterColon.trim();
    if (seenKeys.has(key)) return null;
    seenKeys.add(key);

    if (key === "read" || key === "write") {
      if (rest !== "true" && rest !== "false") return null;
      const boolVal = rest === "true";
      if (key === "read") readVal = boolVal;
      else writeVal = boolVal;
      i += 1;
      continue;
    }

    if (key === "projects" || key === "write_projects") {
      let parsed: ParsedProjectsList | null = null;
      if (rest !== "") {
        parsed = parseInlineProjects(rest);
        if (parsed === null) return null;
        i += 1;
      } else {
        // Block sequence: indented `- item` lines.
        const items: string[] = [];
        let j = i + 1;
        let listIndent: number | null = null;
        while (j < lines.length) {
          const itemRaw = lines[j]!;
          const itemTrim = itemRaw.trim();
          if (itemTrim === "" || itemTrim.startsWith("#")) {
            j += 1;
            continue;
          }
          const itemInd = itemRaw.length - itemRaw.trimStart().length;
          if (itemInd < fieldIndent) break;
          if (!itemTrim.startsWith("- ")) {
            if (itemInd === fieldIndent) break;
            return null;
          }
          if (itemInd < fieldIndent) return null;
          if (listIndent === null) listIndent = itemInd;
          else if (itemInd !== listIndent) return null;
          if (itemTrim.includes("#")) return null;
          const itemVal = parseProjectItem(itemTrim.slice(2));
          if (itemVal === null) return null;
          items.push(itemVal);
          j += 1;
        }
        if (items.length === 0) return null;
        let wildcard = false;
        const set = new Set<string>();
        for (const item of items) {
          if (item === "*") {
            if (items.length !== 1) return null;
            wildcard = true;
          } else {
            set.add(item);
          }
        }
        parsed = { wildcard, projects: set };
        i = j;
      }
      if (key === "projects") projectsVal = parsed;
      else writeProjectsVal = parsed;
      continue;
    }

    return null;
  }

  if (
    readVal === undefined ||
    writeVal === undefined ||
    projectsVal === undefined
  ) {
    return null;
  }

  const entry: ClientPermission = Object.freeze({
    read: readVal,
    write: writeVal,
    wildcard: projectsVal.wildcard,
    projects: projectsVal.projects,
    ...(writeProjectsVal
      ? {
          writeWildcard: writeProjectsVal.wildcard,
          writeProjects: writeProjectsVal.projects,
        }
      : {}),
  });
  return { entry, nextIndex: i };
}

/**
 * Strict canonical fast-path parser for clean `permissions.yaml` files (D-105).
 * Accepts ONLY an unambiguous, ASCII-only, block-indented subset of valid YAML
 * and produces a bit-for-bit identical `PermissionsPolicy` to `parsePermissions`.
 * Returns `null` on ANY syntax outside this strict subset so `PermissionsLoader`
 * immediately falls back to the full `yaml` parser for exact validation and error codes.
 */
export function tryParseCanonicalPermissionsFast(
  raw: string,
): ParsePermissionsResult | null {
  if (typeof raw !== "string") return null;
  const withoutBom = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
  if (
    !ASCII_SAFE_PATTERN.test(withoutBom) ||
    /\r(?!\n)/u.test(withoutBom) ||
    FORBIDDEN_YAML_TOKENS.test(withoutBom)
  ) {
    return null;
  }

  const lines = withoutBom.replace(/\r\n/gu, "\n").split("\n");
  const seenTop = new Set<string>();
  let versionOk = false;
  let defaultsEntry: ClientPermission | undefined;
  let clientsMap: Map<string, ClientPermission> | undefined;

  let i = 0;
  while (i < lines.length) {
    const rawLine = lines[i]!;
    const trimmed = rawLine.trim();
    if (trimmed === "" || trimmed.startsWith("#")) {
      i += 1;
      continue;
    }
    if (rawLine.startsWith(" ")) return null;
    if (trimmed.includes("#")) return null;

    if (trimmed === "version: 1") {
      if (seenTop.has("version")) return null;
      seenTop.add("version");
      versionOk = true;
      i += 1;
      continue;
    }

    if (trimmed === "defaults:") {
      if (seenTop.has("defaults")) return null;
      seenTop.add("defaults");
      const parsed = parseEntryBlock(lines, i + 1, 2);
      if (parsed === null) return null;
      defaultsEntry = parsed.entry;
      i = parsed.nextIndex;
      continue;
    }

    if (trimmed === "clients:") {
      if (seenTop.has("clients")) return null;
      seenTop.add("clients");
      const map = new Map<string, ClientPermission>();
      i += 1;
      while (i < lines.length) {
        const clientLine = lines[i]!;
        const clientTrim = clientLine.trim();
        if (clientTrim === "" || clientTrim.startsWith("#")) {
          i += 1;
          continue;
        }
        const indent = clientLine.length - clientLine.trimStart().length;
        if (indent === 0) break;
        if (indent !== 2) return null;
        if (clientTrim.includes("#") || !clientTrim.endsWith(":")) return null;
        const clientId = clientTrim.slice(0, -1);
        if (
          !WRITER_PATTERN.test(clientId) ||
          AMBIGUOUS_PLAIN_SCALAR.test(clientId) ||
          RESERVED_CLIENT_IDS.has(clientId) ||
          map.has(clientId)
        ) {
          return null;
        }
        const entry = parseEntryBlock(lines, i + 1, 4);
        if (entry === null) return null;
        map.set(clientId, entry.entry);
        i = entry.nextIndex;
      }
      if (map.size === 0) return null;
      clientsMap = map;
      continue;
    }

    return null;
  }

  if (!versionOk || !defaultsEntry || !clientsMap) {
    return null;
  }

  return {
    ok: true,
    policy: Object.freeze({
      version: PERMISSIONS_VERSION,
      defaults: defaultsEntry,
      clients: clientsMap,
    }),
  };
}
