import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { parse } from "yaml";

it("gates the entire release package job on a version tag so model releases skip it", () => {
  const workflow = parse(readFileSync(".github/workflows/release.yml", "utf8"));
  const { version, package: pkg } = workflow.jobs;
  expect(pkg.needs).toBe("version");
  expect(pkg.if).toBe("needs.version.outputs.publish == 'true'");
  expect(version.steps[0].run).toContain('[[ "$TAG" == v* ]]');
  expect(version.if).toBe("startsWith(github.event.release.tag_name, 'v')");
});
