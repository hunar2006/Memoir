#!/usr/bin/env node
// Build a single executable (memoir.exe on Windows) with Node's built-in SEA support.
// Usage: node scripts/build-sea.mjs [--check] [--out <path>]
// Needs `pnpm build` first, plus esbuild and postject installed locally. Nothing is downloaded.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(path.join(root, "package.json"));
const windows = process.platform === "win32";
const FUSE = "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2";

const { values } = parseArgs({
  options: { check: { type: "boolean" }, out: { type: "string" } },
  strict: true,
});
const out = path.resolve(
  values.out ??
    path.join(root, "dist", "sea", windows ? "memoir.exe" : "memoir"),
);
const work = path.join(path.dirname(out), "build");
const entry = path.join(root, "dist", "cli", "main.js");

function resolveLocal(name) {
  try {
    return require.resolve(name);
  } catch {
    return null;
  }
}

function postjectCli() {
  const pkg = resolveLocal("postject/package.json");
  if (pkg === null) return null;
  const bin = JSON.parse(fs.readFileSync(pkg, "utf8")).bin;
  const rel = typeof bin === "string" ? bin : bin?.postject;
  return rel ? path.join(path.dirname(pkg), rel) : null;
}

const [major, minor] = process.versions.node.split(".").map(Number);
const checks = [
  {
    name: "Node 22.13 or newer",
    ok: major > 22 || (major === 22 && minor >= 13),
    found: process.versions.node,
    fix: "Install Node 22.13+ (Node 24 LTS recommended).",
  },
  {
    name: "dist/cli/main.js",
    ok: fs.existsSync(entry),
    found: fs.existsSync(entry) ? "built" : "missing",
    fix: "Run pnpm build first.",
  },
  {
    name: "esbuild (bundler)",
    ok: resolveLocal("esbuild") !== null,
    found: resolveLocal("esbuild") ? "installed" : "not installed",
    fix: "Install it locally as a dev dependency (pnpm add -D esbuild); ask Hunar first.",
  },
  {
    name: "postject (blob injector)",
    ok: postjectCli() !== null,
    found: postjectCli() ? "installed" : "not installed",
    fix: "Install it locally as a dev dependency (pnpm add -D postject); ask Hunar first.",
  },
];

for (const c of checks)
  console.log(
    `${c.ok ? "ok  " : "MISS"} ${c.name}: ${c.found}${c.ok ? "" : ` - ${c.fix}`}`,
  );
const ready = checks.every((c) => c.ok);
if (values.check) {
  console.log(
    ready
      ? `Ready to build ${out}`
      : "Not ready to build memoir.exe; fix the MISS lines above.",
  );
  process.exit(ready ? 0 : 1);
}
if (!ready) {
  console.error(
    "Cannot build: fix the MISS lines above (nothing was downloaded).",
  );
  process.exit(1);
}

fs.rmSync(work, { recursive: true, force: true });
fs.mkdirSync(work, { recursive: true });

// 1. One ESM file. Code finds ui/, skill/ and package.json relative to import.meta.url,
// so the launcher extracts them next to the bundle in the same layout.
const bundle = path.join(work, "main.mjs");
const esbuild = await import(require.resolve("esbuild"));
await esbuild.build({
  entryPoints: [entry],
  outfile: bundle,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  banner: {
    js: 'import { createRequire as __memoirRequire } from "node:module"; const require = __memoirRequire(import.meta.url);',
  },
  logLevel: "warning",
});

// 2. Assets: the bundle, package.json (at root so ../../package.json and ESM "type":"module" resolve), the skill, and every file under ui/.
const assets = {
  "dist/cli/main.js": bundle,
  "package.json": path.join(root, "package.json"),
  "skill/memoir/SKILL.md": path.join(root, "skill", "memoir", "SKILL.md"),
};
for (const file of fs.readdirSync(path.join(root, "ui"), { recursive: true })) {
  const abs = path.join(root, "ui", file);
  if (fs.statSync(abs).isFile())
    assets[`ui/${file.split(path.sep).join("/")}`] = abs;
}

// 3. The SEA main must be CommonJS and can only require built-ins. It extracts the assets
// once per build hash, then loads a loader from disk, whose import() works normally.
const launcher = path.join(work, "launcher.cjs");
fs.writeFileSync(
  launcher,
  `const sea = require("node:sea");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { createRequire } = require("node:module");
const keys = ${JSON.stringify(Object.keys(assets))};
const hash = crypto.createHash("sha256").update(Buffer.from(sea.getAsset("dist/cli/main.js"))).digest("hex").slice(0, 16);
const base = process.env.LOCALAPPDATA || path.join(os.homedir(), ".cache");
const dir = path.join(base, "memoir", "sea", hash);
if (!fs.existsSync(path.join(dir, ".complete"))) {
  for (const key of keys) {
    const target = path.join(dir, ...key.split("/"));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, Buffer.from(sea.getAsset(key)));
  }
  fs.writeFileSync(path.join(dir, "load.cjs"), "module.exports = (u) => import(u);\\n");
  fs.writeFileSync(path.join(dir, ".complete"), "");
}
createRequire(path.join(dir, "load.cjs"))("./load.cjs")(require("node:url").pathToFileURL(path.join(dir, "dist", "cli", "main.js")).href);
`,
);

// 4. Blob, executable copy, signature removal, injection.
const blob = path.join(work, "sea-prep.blob");
const config = path.join(work, "sea-config.json");
fs.writeFileSync(
  config,
  `${JSON.stringify(
    {
      main: launcher,
      output: blob,
      disableExperimentalSEAWarning: true,
      useCodeCache: true,
      assets,
    },
    null,
    2,
  )}\n`,
);
const run = (cmd, args) => execFileSync(cmd, args, { stdio: "inherit" });
run(process.execPath, ["--experimental-sea-config", config]);
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.copyFileSync(process.execPath, out);

function tryRun(cmd, args, hint) {
  try {
    run(cmd, args);
  } catch {
    console.warn(hint);
  }
}
if (windows)
  tryRun(
    "signtool",
    ["remove", "/s", out],
    "signtool not found; the copied node.exe signature stays and becomes invalid after injection. Sign memoir.exe before release.",
  );
if (process.platform === "darwin") run("codesign", ["--remove-signature", out]);

run(process.execPath, [
  postjectCli(),
  out,
  "NODE_SEA_BLOB",
  blob,
  "--sentinel-fuse",
  FUSE,
  ...(process.platform === "darwin"
    ? ["--macho-segment-name", "NODE_SEA"]
    : []),
]);
if (process.platform === "darwin") run("codesign", ["--sign", "-", out]);

console.log(`Built ${out}. Check it with: ${path.basename(out)} --version`);
