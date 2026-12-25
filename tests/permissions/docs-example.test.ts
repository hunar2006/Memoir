import fs from "node:fs/promises";
import { expect, it } from "vitest";
import {
  parsePermissions,
  serializePermissionsTemplate,
} from "../../src/permissions/index.js";

it("adds the documented app to a generated permissions.yaml", async () => {
  const doc = await fs.readFile("docs/setup/other-apps.md", "utf8");
  const [, indent, block] = /^( *)```yaml\r?\n([\s\S]*?)^\1```/mu.exec(doc)!;
  const entry = block!.replace(new RegExp(`^${indent}`, "gmu"), "");
  const generated = serializePermissionsTemplate(["claude-code"]);

  const parsed = parsePermissions(
    generated.replace("clients:\n", `clients:\n${entry}`),
  );

  expect(parsed.ok).toBe(true);
  if (!parsed.ok) return;
  for (const app of ["vscode", "claude-code"])
    expect(parsed.policy.clients.get(app)).toMatchObject({
      read: true,
      write: true,
      wildcard: true,
    });
});
