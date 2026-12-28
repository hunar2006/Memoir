import fs from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { indexFilePath, openIndex } from "../index/index.js";
import {
  analyzeIndexedProject,
  hasFindings,
  type QualityReport,
} from "../quality/index.js";
import {
  folderSlug,
  gitTopLevel,
  isValidSlug,
  projectIdentity,
  readLinks,
  readProjectIdentities,
  resolveStorePath,
  samePath,
} from "../store/index.js";
import { readKeptPairs } from "../store/kept-pairs.js";
import { assertStoreAvailable } from "../tools/context.js";
import { cliFailure } from "../tools/errors.js";
import { gitStateForFolder } from "../tools/git-stamp.js";
import { displayHiddenCodePoints } from "../tools/render-memory.js";
import { hasProjects } from "./context.js";

const USAGE =
  "usage: memoir doctor [--project <slug> | --all] [--repo <dir>] [--json]";

/**
 * The project for `cwd` without writing anything: a `memoir link`, a recorded
 * identity, or a folder name that already has notes. detectProject is not used
 * because it records newly seen identities.
 */
async function detectProjectReadOnly(
  store: string,
  cwd: string,
  known: readonly string[],
): Promise<{ project: string; root: string } | undefined> {
  const root = await gitTopLevel(cwd);
  if (!root) return undefined;
  for (const [folder, slug] of await readLinks(store))
    if (samePath(folder, root)) return { project: slug, root };
  const identities = await readProjectIdentities(store).catch(() => undefined);
  if (!identities) return undefined;
  for (const key of (await projectIdentity(root)).keys) {
    const slug = identities.get(key);
    if (slug) return { project: slug, root };
  }
  const slug = folderSlug(root);
  return slug && known.includes(slug) ? { project: slug, root } : undefined;
}

const day = (created: string | undefined) => created?.slice(0, 10) ?? "?";

function formatReport(report: QualityReport): string {
  const lines: string[] = [];
  const who = (id: string) => {
    const meta = report.notes[id];
    return `${id}  ${meta?.writer ?? "?"}  ${day(meta?.created)}`;
  };
  lines.push(
    `${report.project}: ${report.scanned} notes scanned${report.truncated ? " (newest only)" : ""}`,
  );
  if (report.duplicates.length) {
    lines.push("", `Duplicates (${report.duplicates.length})`);
    for (const d of report.duplicates) {
      lines.push(
        `  ${d.ids.length} notes, similarity ${d.similarity.toFixed(2)}. Newest: ${d.suggestedKeepId}`,
      );
      for (const id of d.ids) lines.push(`    ${who(id)}  ${d.previews[id]}`);
      for (const id of d.suggestedSupersedeIds)
        lines.push(`    Suggested: memoir delete ${id}`);
    }
  }
  if (report.contradictions.length) {
    lines.push(
      "",
      `Potential contradictions (${report.contradictions.length})`,
    );
    for (const c of report.contradictions) {
      lines.push(
        c.subject ? `  ${c.reason} (subject: ${c.subject})` : `  ${c.reason}`,
      );
      lines.push(`    ${who(c.idA)}  ${c.previewA}`);
      lines.push(`    ${who(c.idB)}  ${c.previewB}`);
      lines.push(
        `    Suggested: keep the right one, then memoir delete ${c.idA} or memoir delete ${c.idB}`,
      );
    }
  }
  if (report.stale.length) {
    lines.push("", `Stale notes (${report.stale.length})`);
    for (const s of report.stale) {
      const why =
        s.reason === "missing_files"
          ? `missing files: ${s.missingFiles!.join(", ")}`
          : `handoff is ${s.ageDays} days old`;
      lines.push(`  ${who(s.id)}  ${why}`, `    ${s.preview}`);
      lines.push(`    Suggested: memoir delete ${s.id}`);
    }
  }
  const b = report.briefSuggestion;
  if (b) {
    lines.push(
      "",
      "Brief freshness",
      b.reason === "no_brief"
        ? `  ${report.project} has no brief yet.`
        : `  ${b.notesSinceBrief} notes were added since the brief (${b.currentBriefId}).`,
      "  Suggested draft:",
      ...b.suggestedDraft.split("\n").map((l) => `    ${l}`),
      `  Suggested: ${b.suggestedCommand}`,
    );
  }
  return lines.join("\n");
}

/** `memoir doctor`: read only quality findings. Takes no lock and writes nothing. */
export async function runDoctorCommand(
  args: readonly string[],
  io: {
    out?: (t: string) => void;
    err?: (t: string) => void;
    cwd?: string;
    now?: number;
  } = {},
): Promise<number> {
  const out = io.out ?? ((t) => process.stdout.write(t));
  const err = io.err ?? ((t) => process.stderr.write(t));
  let values: {
    project?: string;
    repo?: string;
    json?: boolean;
    all?: boolean;
  };
  try {
    const parsed = parseArgs({
      args: [...args],
      strict: true,
      allowPositionals: false,
      options: {
        project: { type: "string" },
        repo: { type: "string" },
        json: { type: "boolean" },
        all: { type: "boolean" },
      },
    });
    values = parsed.values;
  } catch {
    err(`[memoir] INVALID_INPUT: ${USAGE}\n`);
    return 1;
  }
  if (
    (values.project !== undefined && !isValidSlug(values.project)) ||
    (values.project !== undefined && values.all) ||
    values.repo === ""
  ) {
    err(`[memoir] INVALID_INPUT: ${USAGE}\n`);
    return 1;
  }
  let repo = values.repo === undefined ? undefined : path.resolve(values.repo);
  if (
    repo !== undefined &&
    !(await fs.stat(repo).then(
      (s) => s.isDirectory(),
      () => false,
    ))
  ) {
    err(`[memoir] INVALID_INPUT: --repo must be a folder.\n`);
    return 1;
  }

  let reports: QualityReport[];
  let single = false;
  try {
    const store = resolveStorePath();
    await assertStoreAvailable(store);
    const hasIndex = await fs.stat(indexFilePath(store)).then(
      () => true,
      () => false,
    );
    if (!hasIndex) {
      if (await hasProjects(store)) {
        err(
          "[memoir] INDEX_UNAVAILABLE: run memoir reindex, then try again.\n",
        );
        return 1;
      }
      reports = [];
    } else {
      let index;
      try {
        index = await openIndex(store, { mode: "readonly" });
      } catch {
        err(
          "[memoir] INDEX_UNAVAILABLE: run memoir reindex, then try again.\n",
        );
        return 1;
      }
      try {
        const known = index.listProjects();
        let targets: string[];
        if (values.all) targets = known;
        else {
          const detected = await detectProjectReadOnly(
            store,
            io.cwd ?? process.cwd(),
            known,
          );
          const project = values.project ?? detected?.project;
          targets = project === undefined ? known : [project];
          single = project !== undefined;
          if (repo === undefined && detected && detected.project === project)
            repo = detected.root;
        }
        reports = [];
        const keptPairs = await readKeptPairs(store).catch(() => {
          err(
            "[memoir] Could not read Keep both choices. Dismissed pairs may appear again.\n",
          );
          return new Set<string>();
        });
        for (const project of targets)
          reports.push(
            await analyzeIndexedProject(index, {
              project,
              keptPairs,
              ...(targets.length === 1 && repo !== undefined
                ? {
                    repoRoot: repo,
                    branch: (await gitStateForFolder(repo)).git_branch,
                  }
                : {}),
              ...(io.now !== undefined ? { now: io.now } : {}),
            }),
          );
      } finally {
        index.close();
      }
    }
  } catch (error) {
    err(`[memoir] ${cliFailure(error)}\n`);
    return 1;
  }

  if (values.json) {
    const payload = single ? reports[0] : { projects: reports };
    out(`${displayHiddenCodePoints(JSON.stringify(payload, null, 2))}\n`);
    return 0;
  }
  const withFindings = reports.filter(hasFindings);
  if (withFindings.length === 0) {
    out("No quality issues found.\n");
    return 0;
  }
  out(
    `${withFindings.map(formatReport).join("\n\n")}\n\nNothing was changed. Each suggestion is yours to apply or ignore.\n`,
  );
  return 0;
}
