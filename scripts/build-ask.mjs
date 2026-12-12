import { build } from "esbuild";
import { writeFile } from "node:fs/promises";

// No server side OpenUI dependency. Generate the prompt from the same schemas
// as the client at build time and keep it off the static allowlist.
process.env.OPENUI_TELEMETRY_DISABLED = "1";
process.env.NODE_ENV = "production";
await build({
  entryPoints: ["ask/library.tsx"],
  platform: "node",
  packages: "external",
  bundle: true,
  format: "esm",
  outfile: "build/ask-library.mjs",
});
const { prompt } = await import("../build/ask-library.mjs");
await writeFile("ui/ask-prompt.txt", prompt());
await build({
  entryPoints: ["ask/main.tsx"],
  bundle: true,
  minify: true,
  platform: "browser",
  define: { "process.env.NODE_ENV": '"production"' },
  target: ["es2022"],
  outfile: "ui/ask.js",
});
