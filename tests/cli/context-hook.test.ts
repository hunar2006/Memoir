import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runContextCommand } from "../../src/cli/context.js";
import { rebuildIndex } from "../../src/index/index.js";
import {
  formatCreated,
  generateId,
  writeMemoryFile,
  type MemoryFile,
} from "../../src/store/index.js";
import {
  writeFullAccessPermissions,
  writeSyntheticPermissions,
} from "../tools/helpers.js";

let root: string;
let store: string;
let clock = Date.parse("2026-12-07T10:00:00Z");

async function note(fields: Partial<MemoryFile> & { body: string }) {
  clock += 60_000;
  await writeMemoryFile(store, {
    id: generateId(),
    project: "global",
    tags: ["instruction"],
    writer: "user",
    created: formatCreated(new Date(clock)),
    status: "active",
    ...fields,
  } as MemoryFile);
  await rebuildIndex(store);
}

async function hook(client = "codex", stdin = JSON.stringify({ cwd: root })) {
  const r = { out: "", err: "" };
  const code = await runContextCommand(
    ["--hook", "--client", client, "--home", store],
    {
      out: (t) => (r.out += t),
      err: (t) => (r.err += t),
      stdin: (async function* () {
        yield Buffer.from(stdin);
      })(),
    },
  );
  return { code, ...r };
}

const codexText = (out: string): string =>
  (JSON.parse(out) as { hookSpecificOutput: { additionalContext: string } })
    .hookSpecificOutput.additionalContext;

describe(
  "memoir context --hook: global rules only",
  { timeout: 30_000 },
  () => {
    beforeEach(async () => {
      root = await fs.realpath(
        await fs.mkdtemp(path.join(os.tmpdir(), "memoir-hook-")),
      );
      store = path.join(root, "store");
      await fs.mkdir(path.join(store, "projects"), { recursive: true });
      await writeFullAccessPermissions(store, ["codex", "cursor", "plain"]);
    });

    afterEach(async () => {
      await fs.rm(root, { recursive: true, force: true });
    });

    it("sends the user's global rules and nothing else", async () => {
      await note({ body: "Use pnpm." });
      await note({ writer: "codex", body: "UNCONFIRMED tool rule." });
      await note({ status: "flagged", body: "FLAGGED rule." });
      await note({ project: "fec", body: "PROJECT rule." });
      await note({ project: "fec", tags: ["brief"], body: "BRIEF text." });
      await note({
        project: "fec",
        tags: ["handoff"],
        writer: "codex",
        body: "HANDOFF next step.",
      });
      await note({ project: "fec", tags: [], body: "ORDINARY note." });
      expect(codexText((await hook()).out)).toBe(
        "Global rule (user): Use pnpm.\n",
      );
    });

    it("prints nothing without global rules, even with a brief and a handoff", async () => {
      await note({ project: "fec", tags: ["brief"], body: "Brief." });
      await note({ project: "fec", tags: ["handoff"], body: "Handoff." });
      expect(await hook()).toEqual({ code: 0, out: "", err: "" });
    });

    it("prints nothing for a client that cannot read global, or on bad input", async () => {
      await note({ body: "Use pnpm." });
      expect(await hook("codex", "not json")).toEqual({
        code: 0,
        out: "",
        err: "",
      });
      await writeSyntheticPermissions(store, {
        clients: { codex: { read: true, write: false, projects: ["fec"] } },
      });
      expect(await hook()).toEqual({ code: 0, out: "", err: "" });
    });

    it("keeps the cursor, codex and plain wrappers", async () => {
      await note({ body: "Use pnpm." });
      const cursor = JSON.parse((await hook("cursor")).out) as {
        additional_context: string;
      };
      expect(cursor.additional_context).toBe("Global rule (user): Use pnpm.\n");
      const codex = JSON.parse((await hook("codex")).out) as {
        hookSpecificOutput: { hookEventName: string };
      };
      expect(codex.hookSpecificOutput.hookEventName).toBe("SessionStart");
      expect((await hook("plain")).out).toBe("Global rule (user): Use pnpm.\n");
    });
  },
);
