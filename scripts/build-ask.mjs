import { build } from "esbuild";
import { readFile, writeFile } from "node:fs/promises";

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
  plugins: [
    {
      name: "omit-openui-telemetry",
      setup(plugin) {
        // The pinned distribution names this region. Recheck it on upgrades.
        plugin.onLoad(
          { filter: /[\\/]lang-core[\\/]dist[\\/]validation-[^/\\]+\.mjs$/ },
          async ({ path }) => {
            const source = await readFile(path, "utf8");
            const start = source.indexOf("//#region src/telemetry/runtime.ts");
            const end = source.indexOf("//#endregion", start);
            if (start === -1 || end === -1)
              throw new Error(
                "Review OpenUI runtime telemetry before building.",
              );
            const contents =
              source.slice(0, start) +
              "function recordSystemPromptGeneration(){}\n" +
              "function prepareParserParseTelemetry(){}\n" +
              "function captureParserParseResult(){}\n" +
              "function captureParserParseException(){}\n" +
              source.slice(end);
            return { contents, loader: "js" };
          },
        );
      },
    },
  ],
  bundle: true,
  minify: true,
  platform: "browser",
  // The island receives a session bound transport from app.js. It needs no
  // network globals. Compiling these out also removes OpenUI runtime telemetry.
  define: {
    "process.env.NODE_ENV": '"production"',
    "globalThis.fetch": "undefined",
    fetch: "undefined",
  },
  target: ["es2022"],
  outfile: "ui/ask.js",
});
if (
  /OPENUI_POSTHOG|OPENUI_RUNTIME_TELEMETRY|cloudfront\.net|\bfetch\s*\(/u.test(
    await readFile("ui/ask.js", "utf8"),
  )
)
  throw new Error("Review Ask network access before packaging.");
