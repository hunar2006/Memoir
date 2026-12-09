import { describe, expect, it } from "vitest";
import type { IndexedMemory } from "../../src/index/index.js";
import { excerpt } from "../../src/tools/search-memory.js";

const note = (content: string) => ({ id: "n", content }) as IndexedMemory;
const cut = (content: string, query: string) =>
  excerpt(note(content), query) as IndexedMemory & { excerpt_of?: number };

describe("search excerpts", () => {
  it("leaves short notes whole", () => {
    expect(cut("short maple note", "maple").excerpt_of).toBeUndefined();
  });

  it("stays well formed and bounded on unspaced CJK ending in an emoji", () => {
    const content = "漢".repeat(1_199) + "🙂";
    const result = cut(content, "漢");
    // No lone surrogate halves.
    expect(result.content).not.toMatch(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u,
    );
    expect(Array.from(result.content).length).toBeLessThanOrEqual(604);
    expect(result.excerpt_of).toBe(1_200);
  });

  it("finds a one letter query, an inline tag filter and a whole word", () => {
    const filler = "lorem ipsum dolor ".repeat(60);
    expect(cut(`${filler} x marks the spot ${filler}`, "x").content).toContain(
      "x marks the spot",
    );
    expect(
      cut(`${filler} the walrus fact ${filler}`, "tag:zoo walrus").content,
    ).toContain("the walrus fact");
    // "cat" inside "concatenate" comes first, but the whole word wins.
    expect(
      cut(`concatenate ${filler} the cat fact ${filler}`, "cat").content,
    ).toContain("the cat fact");
  });

  it("cuts on whitespace and marks both cut ends", () => {
    const words = Array.from({ length: 400 }, (_, i) => `word${i}`).join(" ");
    const result = cut(words, "word200");
    expect(result.content).toMatch(/^… word\d+ /u);
    expect(result.content).toMatch(/ word\d+ …$/u);
    expect(result.content).toContain("word200");
  });
});
