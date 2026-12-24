import type { LaunchCommand } from "./init.js";

const STRING = String.raw`"(?:[^"\\\r\n]|\\.)*"|'[^'\r\n]*'`;
const KEY = `(?:[A-Za-z0-9_-]+|${STRING})`;
const PATH = `${KEY}(?:[ \\t]*\\.[ \\t]*${KEY})*`;
const ASSIGNMENT = new RegExp(
  `^(${PATH})[ \\t]*=[ \\t]*([^]*\\S)[ \\t]*$`,
  "u",
);
const TABLE = new RegExp(`^\\[[ \\t]*(${PATH})[ \\t]*\\]$`, "u");
const ARRAY_TABLE = new RegExp(`^\\[\\[[ \\t]*(${PATH})[ \\t]*\\]\\]$`, "u");
const LONE_SURROGATE = /[\uD800-\uDFFF]/u;

function tomlStringValue(raw: string): string {
  if (raw.startsWith("'")) return raw.slice(1, -1);
  // The editable subset uses TOML basic escapes shared with JSON.
  if (/\\(?:[^"\\btnfru]|u(?![\da-f]{4}))/iu.test(raw.replace(/\\\\/gu, ""))) {
    throw new Error("Unsupported TOML escape");
  }
  const value = JSON.parse(raw) as string;
  if (LONE_SURROGATE.test(value)) throw new Error("Invalid TOML string");
  return value;
}

function keyPath(raw: string): string[] {
  return [...raw.matchAll(new RegExp(KEY, "gu"))].map(([key]) =>
    key.startsWith('"') || key.startsWith("'") ? tomlStringValue(key) : key,
  );
}

interface Statement {
  readonly source: string;
  readonly start: number;
  readonly end: number;
  readonly commented: boolean;
}

/** Find statement boundaries without editing strings, array continuations or comments. */
function statements(text: string): Statement[] {
  const result: Statement[] = [];
  const stack: string[] = [];
  const tokens = new RegExp(`${STRING}|["'#\\[\\]{}]`, "gu");
  let source = "";
  let commented = false;
  let start = 0;
  let offset = 0;
  for (const [line] of text.matchAll(/[^\r\n]*(?:\r\n|\n|$)/gu)) {
    if (line === "") break;
    const end = offset + line.length;
    let comment: number | undefined;
    for (const match of line.matchAll(tokens)) {
      const token = match[0];
      if (token === "#") {
        comment = match.index;
        break;
      }
      if (token.startsWith('"') || token.startsWith("'")) {
        if (
          token.length === 1 ||
          line.startsWith(token[0]!.repeat(3), match.index)
        ) {
          throw new Error("Unsupported TOML string boundary");
        }
      } else if (token === "[" || token === "{") {
        stack.push(token === "[" ? "]" : "}");
      } else if (stack.pop() !== token) {
        throw new Error("Unbalanced TOML value");
      }
    }
    if (source === "") start = offset;
    const code = line.slice(0, comment).trim();
    if (code !== "") source += `${source === "" ? "" : "\n"}${code}`;
    commented ||= source !== "" && comment !== undefined;
    if (source !== "" && stack.length === 0) {
      result.push({ source, start, end, commented });
      source = "";
      commented = false;
    }
    offset = end;
  }
  if (offset !== text.length || stack.length > 0)
    throw new Error("Incomplete TOML value");
  return result;
}

/** Split the editable arrays and inline tables at top-level commas. */
function items(value: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (const match of value.matchAll(
    new RegExp(`${STRING}|[\\[\\]{},]`, "gu"),
  )) {
    const token = match[0];
    if (token === "[" || token === "{") depth += 1;
    else if (token === "]" || token === "}") depth -= 1;
    else if (token === "," && depth === 0) {
      parts.push(value.slice(start, match.index).trim());
      start = match.index + 1;
    }
  }
  const tail = value.slice(start).trim();
  if (tail !== "") parts.push(tail);
  return parts;
}

const quotedString = new RegExp(`^(?:${STRING})$`, "u");

/** Add only fields that the generated server entry owns. */
function readField(
  fields: Map<string, string>,
  key: string[],
  value: string,
  editing: boolean,
): void {
  const name = key.join(".");
  if (key.some((part) => part.includes(".")))
    throw new Error("Ambiguous TOML server field");
  if (name === "env" || key.length === 0) {
    if (
      !value.startsWith("{") ||
      !value.endsWith("}") ||
      /\n|,\s*\}$/u.test(value)
    )
      throw new Error("Unsupported TOML inline table");
    if (
      name === "env" &&
      [...fields.keys()].some(
        (field) => field === "env" || field.startsWith("env."),
      )
    )
      throw new Error("Duplicate TOML environment");
    for (const part of items(value.slice(1, -1))) {
      const entry = ASSIGNMENT.exec(part);
      if (!entry) throw new Error("Unsupported TOML inline entry");
      readField(fields, [...key, ...keyPath(entry[1]!)], entry[2]!, editing);
    }
    if (name === "env") fields.set(name, "");
    return;
  }
  if (fields.has(name) || (key[0] === "env" && fields.has("env")))
    throw new Error("Ambiguous TOML server field");
  if (name === "args" && value.startsWith("[") && value.endsWith("]")) {
    for (const arg of items(value.slice(1, -1))) {
      if (!quotedString.test(arg)) throw new Error("Unsupported TOML argument");
      tomlStringValue(arg);
    }
    fields.set(name, value);
  } else if (
    ["command", "env.MEMOIR_CLIENT", "env.MEMOIR_HOME"].includes(name) &&
    quotedString.test(value)
  ) {
    fields.set(name, tomlStringValue(value));
  } else if (
    editing ||
    name === "env.MEMOIR_CLIENT" ||
    name === "env.MEMOIR_HOME"
  ) {
    throw new Error("Unmanaged TOML server field");
  }
}

/** Keep all text outside recognized Memoir declarations verbatim. */
function inspectToml(text: string, editing: boolean) {
  const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
  const body = text.slice(bom.length);
  const fields = new Map<string, string>();
  const tables = new Set<string>();
  const keys = new Set<string>();
  const arrays: string[][] = [];
  const removed: Statement[] = [];
  let scope: string[] = [];
  let form: "table" | "dotted" | "inline" | undefined;
  let rootServersDotted = false;
  for (const statement of statements(body)) {
    const { source } = statement;
    const table = TABLE.exec(source);
    const array = ARRAY_TABLE.exec(source);
    const pair = !table && !array ? ASSIGNMENT.exec(source) : null;
    if (table || array) scope = keyPath((table ?? array)![1]!);
    else if (!pair) throw new Error("Unrecognized TOML declaration");

    const key = pair ? [...scope, ...keyPath(pair[1]!)] : scope;
    const keyId = JSON.stringify(key);
    if (array) arrays.push(scope);
    if (!arrays.some((prefix) => prefix.every((part, i) => part === key[i]))) {
      const seen = pair ? keys : tables;
      if (seen.has(keyId) || (pair ? tables : keys).has(keyId))
        throw new Error("Duplicate TOML declaration");
      seen.add(keyId);
    }
    if (key[0] !== "mcp_servers") continue;
    if (pair && key.length === 1) throw new Error("Inline TOML server map");
    if (array && (key.length === 1 || key[1] === "memoir"))
      throw new Error("TOML server array");
    if (pair && scope.length === 0) rootServersDotted = true;
    if (table && key.length === 1 && rootServersDotted)
      throw new Error("Duplicate TOML server map");
    if (key[1] !== "memoir") continue;
    if (editing && statement.commented)
      throw new Error("Comment on a Memoir TOML declaration");

    const nextForm =
      table || scope[1] === "memoir"
        ? "table"
        : key.length === 2
          ? "inline"
          : "dotted";
    if (form !== undefined && form !== nextForm)
      throw new Error("Conflicting Memoir TOML declarations");
    form = nextForm;
    const field = key.slice(2);
    if (table) {
      if (
        editing &&
        field.length > 0 &&
        !(field.length === 1 && field[0] === "env")
      )
        throw new Error("Unmanaged Memoir TOML table");
      if (
        field.length === 1 &&
        [...fields.keys()].some(
          (name) => name === "env" || name.startsWith("env."),
        )
      )
        throw new Error("Duplicate Memoir TOML environment");
    } else if (pair) {
      readField(fields, field, pair[2]!, editing);
    }
    removed.push(statement);
  }

  let kept = bom;
  let end = 0;
  for (const statement of removed) {
    kept += body.slice(end, statement.start);
    end = statement.end;
  }
  return { fields, kept: kept + body.slice(end), hasEntry: removed.length > 0 };
}

export function readTomlConfig(text: string, mode: "read" | "edit" = "edit") {
  try {
    return inspectToml(text, mode === "edit");
  } catch {
    return null;
  }
}

export function tomlString(value: string): string {
  return !value.includes("'") && !/[\x00-\x1f\x7f]/u.test(value)
    ? `'${value}'`
    : JSON.stringify(value).replaceAll("\x7f", "\\u007f");
}

export function formatTomlConfig(
  kept: string,
  launch: LaunchCommand,
  storePath: string,
  original = kept,
): string | null {
  if (
    [launch.command, ...launch.args, storePath].some((value) =>
      LONE_SURROGATE.test(value),
    )
  )
    return null;
  const eol = original.includes("\r\n") ? "\r\n" : "\n";
  const separator =
    kept === "" || kept === "\uFEFF" || kept.endsWith("\n") ? "" : eol;
  const block = [
    "[mcp_servers.memoir]",
    `command = ${tomlString(launch.command)}`,
    `args = [${launch.args.map(tomlString).join(", ")}]`,
    `env = { MEMOIR_CLIENT = "codex", MEMOIR_HOME = ${tomlString(storePath)} }`,
    "",
  ].join(eol);
  return kept + separator + block;
}
