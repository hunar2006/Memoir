import { DatabaseSync } from "node:sqlite";
import { indexFilePath } from "./paths.js";
import { INDEX_SCHEMA_VERSION } from "./types.js";

/** Startup compatibility probe. Full integrity checks belong to the index open. */
export function isIndexMetaCompatibleSync(
  storePath: string,
  safetyRulesVersion: string,
): boolean {
  try {
    const db = new DatabaseSync(indexFilePath(storePath), { readOnly: true });
    try {
      const rows = db
        .prepare(
          "SELECT key, value FROM meta WHERE key IN ('schema_version', 'safety_rules_version')",
        )
        .all();
      return (
        rows.length === 2 &&
        rows.some(
          (row) =>
            row.key === "schema_version" &&
            row.value === String(INDEX_SCHEMA_VERSION),
        ) &&
        rows.some(
          (row) =>
            row.key === "safety_rules_version" &&
            row.value === safetyRulesVersion,
        )
      );
    } finally {
      db.close();
    }
  } catch {
    return false;
  }
}
