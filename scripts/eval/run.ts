import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runCli } from "./cli.js";
import { areCanonicalPathsEqual } from "./paths.js";

function isDirectEntryPoint(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  const currentFile = fileURLToPath(import.meta.url);
  try {
    const realEntry = fs.realpathSync(entry);
    const realCurrent = fs.realpathSync(currentFile);
    return areCanonicalPathsEqual(realEntry, realCurrent);
  } catch {
    const resolvedEntry = path.resolve(entry);
    const resolvedCurrent = path.resolve(currentFile);
    return areCanonicalPathsEqual(resolvedEntry, resolvedCurrent);
  }
}

if (isDirectEntryPoint()) {
  const exitCode = await runCli(process.argv.slice(2));
  process.exitCode = exitCode;
}
