import fs from "node:fs/promises";
import { describe, expect, it } from "vitest";

// The writer to app name and logo table lives in both the classic page (ui/app.js)
// and the Ask page (ask/cards/shared.tsx); this keeps a rename from landing in one only.
const table = (source: string) =>
  [...source.matchAll(/"?([a-z-]+)"?: \["([^"]+)", "([a-z-]+)"\]/gu)]
    .map((m) => `${m[1]}=${m[2]}=${m[3]}`)
    .sort();

describe("app names", () => {
  it("are the same on both pages", async () => {
    const page = table(await fs.readFile("ui/app.js", "utf8"));
    const ask = table(await fs.readFile("ask/cards/shared.tsx", "utf8"));
    expect(page.length).toBeGreaterThanOrEqual(5);
    expect(ask).toEqual(page);
  });
});
