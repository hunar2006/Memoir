import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";

const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
function compile(...args) {
  execFileSync(process.execPath, [tsc, ...args], {
    stdio: "inherit",
    windowsHide: true,
  });
}
if (process.argv.includes("--check")) {
  compile("--noEmit");
  compile("-p", "ask/tsconfig.json");
} else {
  compile("-p", "tsconfig.build.json");
  await import("./build-ask.mjs");
}
