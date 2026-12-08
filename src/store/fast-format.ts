import { validateId } from "./id.js";
import type { MemoryFile, MemoryStatus, ParseMemoryResult } from "./types.js";
import {
  validateCreated,
  validateFlags,
  validateSlug,
  validateStatus,
  validateTags,
  validateWriter,
} from "./validate.js";

const OPENING_DELIMITER = /^\uFEFF?---(?:\r\n|\r|\n)/;
const CLOSING_DELIMITER = /(?:^|\r\n|\r|\n)---(?:\r\n|\r|\n|$)/;
const FILE_TERMINATOR = /(?:\r\n|\r|\n)$/;
const YAML_ASCII_SAFE = /^[\x20-\x7e\r\n]*$/u;
const FORBIDDEN_YAML = /[\t&*{}|>!'\\"#]|<<|^(?:---|\.\.\.)(?:\s|$)/mu;
const GIT_COMMIT_PATTERN = /^[0-9a-f]{7,64}$/u;
const GIT_BRANCH_PATTERN = /^[\x21-\x7e]{1,200}$/u;
// YAML 1.2 / 1.1 plain scalars that a full YAML parser decodes as non-strings
// (booleans, null, numbers, floats, timestamps) or flow/indicator syntax.
const YAML_NON_STRING_SCALAR =
  /^(?:true|false|null|~|yes|no|on|off|[-+]?(?:0x[0-9a-f]+|0o[0-7]+|\d+(?:\.\d*)?(?:[eE][-+]?\d+)?)|[-+]?\.(?:inf|nan)|\d{4}-\d{2}-\d{2}(?:[tT ].*)?)$/iu;
const YAML_SPECIAL_LEADING = /^[\[\],?\-:@`%]/u;

function isSafePlainYamlString(value: string): boolean {
  return (
    value !== "" &&
    !YAML_SPECIAL_LEADING.test(value) &&
    !YAML_NON_STRING_SCALAR.test(value)
  );
}

function normalizeLineEndingsFast(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function parseInlineSimpleList(rawValue: string): string[] | null {
  if (!rawValue.startsWith("[") || !rawValue.endsWith("]")) return null;
  const inner = rawValue.slice(1, -1).trim();
  if (inner === "") return [];
  const items = inner.split(",").map((part) => part.trim());
  for (const item of items) {
    if (
      item === "" ||
      item.includes(":") ||
      item.includes(" ") ||
      !isSafePlainYamlString(item)
    ) {
      return null;
    }
  }
  return items;
}

/**
 * Strict canonical fast-path parser for Memoir-generated Markdown frontmatter
 * (zero `yaml` import). Accepts ONLY unambiguous plain ASCII frontmatter matching
 * Memoir's exact schema and returns `null` on ANY non-canonical YAML, quote,
 * comment, duplicate key, unknown key, or validation failure so the caller falls
 * back to `parseMemory` (full `yaml` parser) for exact error reporting.
 */
export function tryParseCanonicalMemoryFast(
  raw: string,
  options?: { readonly preserveBodyLineEndings?: boolean },
): ParseMemoryResult | null {
  if (typeof raw !== "string") return null;
  const opening = OPENING_DELIMITER.exec(raw);
  if (!opening) return null;
  const rest = raw.slice(opening[0].length);
  const closing = CLOSING_DELIMITER.exec(rest);
  if (!closing) return null;

  const yamlText = rest.slice(0, closing.index);
  if (!YAML_ASCII_SAFE.test(yamlText) || FORBIDDEN_YAML.test(yamlText)) {
    return null;
  }

  const bodyOffset = opening[0].length + closing.index + closing[0].length;
  const lines = yamlText.replace(/\r\n/gu, "\n").replace(/\r/gu, "\n").split("\n");
  const seen = new Set<string>();
  const fields: Record<string, string | string[]> = Object.create(null);

  for (let i = 0; i < lines.length; ) {
    const line = lines[i]!;
    if (line.trim() === "") {
      i += 1;
      continue;
    }
    if (line.startsWith(" ")) return null;
    const colon = line.indexOf(":");
    if (colon <= 0) return null;
    const key = line.slice(0, colon);
    if (seen.has(key)) return null;
    seen.add(key);

    const afterColon = line.slice(colon + 1);
    if (afterColon !== "" && afterColon[0] !== " ") return null;
    const restVal = afterColon.trim();
    if (restVal === "") {
      // Only allow block sequence (`  - item`) for list fields.
      if (key !== "tags" && key !== "flags" && key !== "supersedes") {
        return null;
      }
      const list: string[] = [];
      let j = i + 1;
      let listIndent: number | null = null;
      while (j < lines.length) {
        const sub = lines[j]!;
        if (sub.trim() === "") {
          j += 1;
          continue;
        }
        const ind = sub.length - sub.trimStart().length;
        if (ind === 0) break;
        const subTrim = sub.trim();
        if (!subTrim.startsWith("- ")) return null;
        if (listIndent === null) listIndent = ind;
        else if (ind !== listIndent) return null;
        const item = subTrim.slice(2).trim();
        if (
          item === "" ||
          item.includes(":") ||
          item.includes(" ") ||
          !isSafePlainYamlString(item)
        ) {
          return null;
        }
        list.push(item);
        j += 1;
      }
      if (list.length === 0) return null;
      fields[key] = list;
      i = j;
      continue;
    }

    if (key === "tags" || key === "flags" || key === "supersedes") {
      const parsedList = parseInlineSimpleList(restVal);
      if (parsedList === null) return null;
      fields[key] = parsedList;
      i += 1;
      continue;
    }

    if (
      key === "id" ||
      key === "project" ||
      key === "writer" ||
      key === "created" ||
      key === "status" ||
      key === "git_branch" ||
      key === "git_commit" ||
      key === "confirmed_by" ||
      key === "confirmed_at"
    ) {
      if (restVal.includes(" ")) return null;
      if (
        key !== "created" &&
        key !== "confirmed_at" &&
        !isSafePlainYamlString(restVal)
      ) {
        return null;
      }
      fields[key] = restVal;
      i += 1;
      continue;
    }

    // Any unknown key falls back to full YAML parser.
    return null;
  }

  const id = fields.id;
  const project = fields.project;
  const tags = fields.tags;
  const writer = fields.writer;
  const created = fields.created;
  const status = fields.status;
  if (
    typeof id !== "string" ||
    typeof project !== "string" ||
    !Array.isArray(tags) ||
    typeof writer !== "string" ||
    typeof created !== "string" ||
    typeof status !== "string"
  ) {
    return null;
  }

  if (
    validateId(id) !== null ||
    validateSlug(project) !== null ||
    validateTags(tags) !== null ||
    validateWriter(writer) !== null ||
    validateCreated(created) !== null ||
    validateStatus(status) !== null
  ) {
    return null;
  }

  const validStatus = status as MemoryStatus;
  let flags: string[] | undefined;
  if (seen.has("flags")) {
    if (
      !Array.isArray(fields.flags) ||
      validateFlags(fields.flags, validStatus) !== null
    ) {
      return null;
    }
    flags = [...fields.flags];
  } else if (validStatus !== "active") {
    return null;
  }

  const rawBody = raw.slice(bodyOffset).replace(FILE_TERMINATOR, "");
  const memory: MemoryFile = {
    id,
    project,
    tags: [...tags],
    writer,
    created,
    status: validStatus,
    body: options?.preserveBodyLineEndings
      ? rawBody
      : normalizeLineEndingsFast(rawBody),
  };
  if (flags !== undefined) {
    memory.flags = flags;
  }
  if (seen.has("supersedes")) {
    const sup = fields.supersedes;
    if (
      Array.isArray(sup) &&
      sup.length > 0 &&
      sup.length <= 5 &&
      sup.every((s) => validateId(s) === null) &&
      new Set(sup).size === sup.length
    ) {
      memory.supersedes = [...sup];
    } else {
      return null;
    }
  }
  if (seen.has("git_branch")) {
    if (
      typeof fields.git_branch === "string" &&
      GIT_BRANCH_PATTERN.test(fields.git_branch)
    ) {
      memory.git_branch = fields.git_branch;
    } else {
      return null;
    }
  }
  if (seen.has("git_commit")) {
    if (
      typeof fields.git_commit === "string" &&
      GIT_COMMIT_PATTERN.test(fields.git_commit)
    ) {
      memory.git_commit = fields.git_commit;
    } else {
      return null;
    }
  }
  if (seen.has("confirmed_by") || seen.has("confirmed_at")) {
    if (
      typeof fields.confirmed_by === "string" &&
      validateWriter(fields.confirmed_by) === null &&
      typeof fields.confirmed_at === "string" &&
      validateCreated(fields.confirmed_at) === null
    ) {
      memory.confirmed_by = fields.confirmed_by;
      memory.confirmed_at = fields.confirmed_at;
    } else {
      return null;
    }
  }

  return { ok: true, memory };
}
