import { describe, expect, it } from "vitest";
import {
  addClientWithFullAccess,
  parsePermissions,
  serializePermissionsTemplate,
} from "../../src/permissions/index.js";

describe("addClientWithFullAccess", () => {
  it("adds the app with full access and keeps the other clients and comments", () => {
    const raw = `# my note\n${serializePermissionsTemplate(["cursor"])}`;
    const next = addClientWithFullAccess(raw, "antigravity");
    expect(next).toContain("# my note");
    const parsed = parsePermissions(next!);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.policy.clients.get("antigravity")).toMatchObject({
      read: true,
      write: true,
      wildcard: true,
    });
    expect(parsed.policy.clients.has("cursor")).toBe(true);
  });

  it("refuses a file without a clients map instead of rewriting it", () => {
    expect(addClientWithFullAccess("version: 1\n", "cursor")).toBeNull();
    expect(addClientWithFullAccess("clients: [\n", "cursor")).toBeNull();
  });
});
