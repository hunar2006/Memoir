import { describe, expect, it } from "vitest";
import { splitClaudeMemoryText } from "../../src/importers/claude-split.js";

describe("splitClaudeMemoryText (D-38)", () => {
  it.each([
    [
      "dash, star, dot and numbered bullets lose their markers",
      "- one\n* two\n• three\n1. four\n12. five",
      ["one", "two", "three", "four", "five"],
    ],
    [
      "indented lines join the bullet above",
      "- parent\n  child line\n    - nested bullet\n- next",
      ["parent\nchild line\n- nested bullet", "next"],
    ],
    [
      "plain lines are their own items",
      "Prefers tabs.\nUses pnpm.",
      ["Prefers tabs.", "Uses pnpm."],
    ],
    [
      "headings and lines ending in a colon are section titles, not items",
      "# Work\n## Tools:\nTooling:\n- uses pnpm\nNotes :",
      ["uses pnpm"],
    ],
    [
      "a leading date prefix stays in the text",
      "- [2026-11-02] - moved to Champaign",
      ["[2026-11-02] - moved to Champaign"],
    ],
    [
      "CRLF, a BOM and blank lines are handled",
      "﻿- a\r\n\r\n- b\r\n",
      ["a", "b"],
    ],
    [
      "a blank line ends a bullet, so a later indented line is its own item",
      "- a\n\n  stray",
      ["a", "stray"],
    ],
    [
      "an indented line with no bullet above is its own item",
      "  indented first\nplain",
      ["indented first", "plain"],
    ],
    ["a marker without text is not an item", "-\n- \nreal", ["real"]],
    [
      "a lone marker followed by an indented line drops the marker without a leading newline",
      "-\n  continuation\n1.\n\tsecond",
      ["continuation", "second"],
    ],
    [
      "underlined (setext) headings are skipped",
      "Title\n====\nWork\n----\n- Uses pnpm",
      ["Uses pnpm"],
    ],
    [
      "underlined (setext) headings with CRLF are skipped",
      "Work\r\n----\r\nTitle\r\n====\r\n- Uses pnpm\r\n",
      ["Uses pnpm"],
    ],
    [
      "an indented heading ends an open bullet instead of appending to it",
      "- Parent\n  ## Section\n  Plain memory",
      ["Parent", "Plain memory"],
    ],
    [
      "an indented colon title ends an open bullet instead of appending to it",
      "- Parent\n  Section:\n  Plain memory",
      ["Parent", "Plain memory"],
    ],
    [
      "a four-space-indented lone dash is not a setext underline and drops the marker",
      "Plain memory\n    -\n    continuation",
      ["Plain memory", "continuation"],
    ],
    [
      "a colon-ending title followed by a dash setext underline consumes the underline",
      "Work:\n----\n- Uses pnpm",
      ["Uses pnpm"],
    ],
    [
      "a colon-ending title followed by an equals setext underline consumes the underline",
      "Work:\n====\n- Uses pnpm",
      ["Uses pnpm"],
    ],
  ])("%s", (_name, input, expected) => {
    expect(splitClaudeMemoryText(input)).toEqual(expected);
  });

  it("returns nothing for empty or blank input", () => {
    expect(splitClaudeMemoryText("")).toEqual([]);
    expect(splitClaudeMemoryText("\n \n\t\n")).toEqual([]);
  });
});
