import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { parse } from "yaml";

it("gates the entire release package job on a version tag so model releases skip it", () => {
  const workflow = parse(readFileSync(".github/workflows/release.yml", "utf8"));
  expect(workflow.jobs.package.if).toBe(
    "startsWith(github.event.release.tag_name, 'v')",
  );
});
