import fs from "node:fs/promises";
import { parseArgs } from "node:util";
import { createStoreGit } from "../git/index.js";
import { splitClaudeMemoryText } from "../importers/claude-split.js";
import { readZipItems } from "../importers/chatgpt.js";
import {
  ImportError,
  runImport,
  type ImporterWriter,
} from "../importers/run.js";
import { isValidSlug, resolveStorePath } from "../store/index.js";
import { assertStoreAvailable } from "../tools/context.js";

// Pasted memory text is small; anything bigger is refused before any write.
export const MAX_CLAUDE_INPUT_BYTES = 1024 * 1024;

async function readCapped(
  source: AsyncIterable<Buffer | string>,
): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of source) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    size += buf.length;
    if (size > MAX_CLAUDE_INPUT_BYTES)
      throw new ImportError(
        "INPUT_TOO_LARGE",
        `input is over ${MAX_CLAUDE_INPUT_BYTES} bytes`,
      );
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

const USAGE =
  "usage: memoir import claude [--file <path>] --project <slug> [--dry-run]" +
  " | memoir import chatgpt-memories [--file <path>] --project <slug> [--dry-run]" +
  " | memoir import chatgpt <export.zip> --project <slug> [--dry-run]" +
  " | memoir import repo [<dir>] --project <slug> [--yes]";

async function readClaudeText(
  file: string | undefined,
  io: { stdin?: AsyncIterable<Buffer | string> & { isTTY?: boolean } },
): Promise<string> {
  if (file !== undefined) {
    const handle = await fs.open(file, "r").catch(() => {
      throw new ImportError("NOT_FOUND", "cannot read --file");
    });
    try {
      return await readCapped(handle.createReadStream());
    } finally {
      await handle.close();
    }
  }
  const stdin = io.stdin ?? process.stdin;
  if (stdin.isTTY)
    throw new ImportError(
      "INVALID_INPUT",
      "pipe the text in, or pass --file <path>",
    );
  return readCapped(stdin);
}

/** `memoir import claude|chatgpt ...` (SPEC 12). Returns the exit code. */
export async function runImportCommand(
  args: readonly string[],
  io: {
    stdin?: AsyncIterable<Buffer | string> & { isTTY?: boolean };
    out?: (text: string) => void;
    err?: (text: string) => void;
  } = {},
): Promise<number> {
  const out = io.out ?? ((t) => process.stdout.write(t));
  const err = io.err ?? ((t) => process.stderr.write(t));
  try {
    const { positionals, values } = (() => {
      try {
        return parseArgs({
          args: [...args],
          allowPositionals: true,
          strict: true,
          options: {
            file: { type: "string" },
            project: { type: "string" },
            "dry-run": { type: "boolean", default: false },
            yes: { type: "boolean", default: false },
          },
        });
      } catch {
        throw new ImportError("INVALID_INPUT", USAGE);
      }
    })();
    const [source, zipPath] = positionals;
    if (values.project === undefined)
      throw new ImportError("INVALID_INPUT", USAGE);
    if (source === "repo" && positionals.length <= 2) {
      if (!isValidSlug(values.project))
        throw new ImportError(
          "INVALID_INPUT",
          "--project must be a valid slug",
        );
      const { runImportRepo } = await import("./rules.js");
      return runImportRepo(
        zipPath ?? ".",
        values.project,
        values.yes === true,
        { out, err },
      );
    }

    let importer: ImporterWriter;
    let items: string[];
    if (
      source === "chatgpt" &&
      positionals.length === 2 &&
      values.file === undefined
    ) {
      importer = "import-chatgpt";
      const stat = await fs.stat(zipPath!).catch(() => null);
      if (!stat?.isFile())
        throw new ImportError("NOT_FOUND", "cannot read the export file");
      items = await readZipItems(zipPath!);
      if (items.length === 0)
        out(
          "No export entries are selected yet (OQ-19 is open), so nothing is imported.\n",
        );
    } else if (
      (source === "claude" || source === "chatgpt-memories") &&
      positionals.length === 1
    ) {
      // D-72: pasted ChatGPT memory text splits by the same D-38 rules.
      importer = source === "claude" ? "import-claude" : "import-chatgpt";
      items = splitClaudeMemoryText(await readClaudeText(values.file, io));
    } else {
      throw new ImportError("INVALID_INPUT", USAGE);
    }

    const store = resolveStorePath();
    await assertStoreAvailable(store);
    await runImport({
      store,
      project: values.project,
      importer,
      items,
      dryRun: values["dry-run"] === true,
      git: createStoreGit({ stderr: (line) => err(line) }),
      out,
    });
    return 0;
  } catch (error) {
    const code =
      error instanceof ImportError
        ? `${error.code}: ${error.message}`
        : ((error as { code?: string }).code ?? "INTERNAL");
    err(`[memoir] ${code}\n`);
    return 1;
  }
}
