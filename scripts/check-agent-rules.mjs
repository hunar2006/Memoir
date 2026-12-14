import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  checkAutomationWiring,
  checkCiWorkflow,
  checkForbiddenProductNames,
  checkInstructionCopies,
  checkLineEndings,
  checkPackageJson,
  checkPowerShellFirstDocs,
  checkProtectedAgentsSection,
  checkSafetyConfig,
  checkSetupDocsNpx,
  checkTrackedArtifacts,
} from "./agent-rule-checks.mjs";

const root = process.cwd();

function read(relativePath) {
  return fs.readFileSync(path.join(root, relativePath), "utf8");
}

function trackedFiles() {
  const output = execFileSync("git", ["ls-files", "-z"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  return output.split("\0").filter(Boolean);
}

const ciText = read(".github/workflows/ci.yml");
const packageJson = JSON.parse(read("package.json"));
const decisionsText = read("DECISIONS.md");
const gitattributes = read(".gitattributes");
const safetyConfig = read("src/safety/config.ts");
const serverSource = read("src/server/instructions.ts");
const skill = read("skill/memoir/SKILL.md");
// The quote of what every tool is told on connect lives in docs/how-it-works.md.
const readme = read("docs/how-it-works.md");
const agents = read("AGENTS.md");

const tracked = trackedFiles().filter((file) => !file.startsWith("evals/"));
const entries = tracked.map((file) => ({
  path: file,
  bytes: fs.readFileSync(path.join(root, file)),
}));
const markdownDocs = entries
  .filter(
    ({ path: file }) =>
      file.endsWith(".md") &&
      !file.startsWith("docs/briefs/") &&
      !file.startsWith("docs/handoffs/") &&
      !file.startsWith("docs/evals/"),
  )
  .map(({ path: file, bytes }) => ({
    path: file,
    text: new TextDecoder().decode(bytes),
  }));
const setupDocs = markdownDocs.filter(({ path: file }) =>
  file.startsWith("docs/setup/"),
);

const violations = [
  ...checkProtectedAgentsSection(agents),
  ...checkCiWorkflow(ciText),
  ...checkAutomationWiring(packageJson, ciText),
  ...checkLineEndings(entries, gitattributes),
  ...checkPackageJson(packageJson, decisionsText),
  ...checkSafetyConfig(safetyConfig, decisionsText),
  ...checkInstructionCopies({ serverSource, skill, readme }),
  ...checkForbiddenProductNames(packageJson),
  ...checkTrackedArtifacts(entries),
  ...checkPowerShellFirstDocs(markdownDocs),
  ...checkSetupDocsNpx(setupDocs),
];

if (violations.length) {
  console.error("Agent instruction rule checks failed:");
  for (const item of violations) {
    console.error(
      `- [${item.check}] ${item.path === undefined ? "" : `${item.path}: `}${item.message}`,
    );
  }
  process.exitCode = 1;
} else {
  console.log(
    `Agent instruction rule checks passed (${tracked.length} tracked files scanned outside evals/).`,
  );
}
