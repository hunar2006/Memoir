export interface RuleViolation {
  check: string;
  message: string;
  path?: string;
}

export interface FileEntry {
  path: string;
  text?: string;
  bytes?: Uint8Array;
}

export interface PackageJsonLike {
  name?: string;
  productName?: string;
  packageManager?: string;
  engines?: Record<string, string>;
  bin?: Record<string, string>;
  repository?: { url?: string };
  homepage?: string;
  bugs?: string;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  [key: string]: unknown;
}

export interface CommitInfo {
  sha: string;
  subject: string;
  body: string;
  authorName: string;
  authorEmail: string;
}

export declare function checkProtectedAgentsSection(
  agentsText: string,
): RuleViolation[];
export declare function checkCiWorkflow(ciText: string): RuleViolation[];
export declare function checkAutomationWiring(
  packageJson: PackageJsonLike,
  ciText: string,
): RuleViolation[];
export declare function checkLineEndings(
  entries: FileEntry[],
  gitattributes: string,
): RuleViolation[];
export declare function checkPackageJson(
  packageJson: PackageJsonLike,
  decisionsText: string,
): RuleViolation[];
export declare function checkSafetyConfig(
  configText: string,
  decisionsText: string,
): RuleViolation[];
export declare function checkInstructionCopies(input: {
  serverSource: string;
  skill: string;
  readme: string;
}): RuleViolation[];
export declare function checkForbiddenProductNames(
  packageJson: PackageJsonLike,
): RuleViolation[];
export declare function checkTrackedArtifacts(
  entries: FileEntry[],
): RuleViolation[];
export declare function checkPowerShellFirstDocs(
  files: { path: string; text: string }[],
): RuleViolation[];
export declare function checkSetupDocsNpx(
  files: { path: string; text: string }[],
): RuleViolation[];
export declare function checkBranchName(branch: string): RuleViolation[];
export declare function checkCommitMessages(
  commits: CommitInfo[],
): RuleViolation[];
export declare function checkHandoffFormat(
  text: string,
  path: string,
): RuleViolation[];
export declare function checkBriefFormat(
  text: string,
  path: string,
): RuleViolation[];
export declare function extractAllowedPathRules(briefText: string): {
  positives: string[];
  negatives: string[];
};
export declare function checkFilesWithinBrief(
  files: string[],
  briefText: string,
  briefPath: string,
): RuleViolation[];
export declare function checkProtectedPathCombination(
  files: string[],
): RuleViolation[];
export declare function checkPullRequestTitle(title: string): RuleViolation[];
export declare function checkPullRequestTaskConsistency(
  title: string,
  commits: CommitInfo[],
): RuleViolation[];
export declare function checkPullRequestBody(
  body: string,
  addedHandoffs: string[],
): RuleViolation[];
