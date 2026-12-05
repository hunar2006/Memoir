import { readFileSync } from "node:fs";

/**
 * The package version. package.json sits one level above both src/ and dist/ and
 * ships with the package; a build elsewhere (tests) reports 0.0.0 instead of failing.
 */
export function packageVersion(): string {
  try {
    const pkg: unknown = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    );
    const version = (pkg as { version?: unknown }).version;
    return typeof version === "string" ? version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}
