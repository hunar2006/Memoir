import { execFileSync } from "node:child_process";
import fs from "node:fs";
import {
  checkBranchName,
  checkBriefFormat,
  checkCommitMessages,
  checkFilesWithinBrief,
  checkHandoffFormat,
  checkProtectedPathCombination,
  checkPullRequestBody,
  checkPullRequestTaskConsistency,
  checkPullRequestTitle,
} from "./agent-rule-checks.mjs";

function git(args, options = {}) {
  return execFileSync("git", args, {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    ...options,
  });
}

function eventPullRequest() {
  if (process.env.GITHUB_EVENT_PATH) {
    try {
      const event = JSON.parse(
        fs.readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"),
      );
      if (event.pull_request) return event.pull_request;
    } catch (error) {
      throw new Error(`Could not read GITHUB_EVENT_PATH: ${error.message}`);
    }
  }
  if (
    process.env.PR_BASE_SHA &&
    process.env.PR_HEAD_SHA &&
    process.env.PR_HEAD_REF &&
    process.env.PR_TITLE
  ) {
    return {
      base: { sha: process.env.PR_BASE_SHA },
      head: { sha: process.env.PR_HEAD_SHA, ref: process.env.PR_HEAD_REF },
      title: process.env.PR_TITLE,
      body: process.env.PR_BODY ?? "",
    };
  }
  return null;
}

function parseCommits(base, head) {
  const format = "%H%x1f%s%x1f%b%x1f%an%x1f%ae%x1e";
  const output = git([
    "log",
    "--no-merges",
    "--reverse",
    `--format=${format}`,
    `${base}..${head}`,
  ]);
  return output
    .split("\x1e")
    .map((record) => record.replace(/^\n+/u, "").replace(/\n+$/u, ""))
    .filter(Boolean)
    .map((record) => {
      const [sha, subject, body, authorName, authorEmail] = record.split("\x1f");
      return { sha, subject, body, authorName, authorEmail };
    })
    .filter((commit) => commit.sha);
}

function parseChangedFiles(base, head) {
  const output = git([
    "diff",
    "--name-status",
    "--no-renames",
    `${base}...${head}`,
  ]);
  return output
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [status, file] = line.split("\t");
      return { status, path: file };
    })
    .filter(({ status, path }) => status && path);
}

function showFile(head, file) {
  try {
    return git(["show", `${head}:${file}`]);
  } catch {
    return null;
  }
}

function violation(check, message, path) {
  return path === undefined
    ? { check, message }
    : { check, message, path };
}

const pullRequest = eventPullRequest();
if (pullRequest === null) {
  console.log(
    "No pull request context found; skipping PR-only agent rule checks.",
  );
  process.exit(0);
}

const base = pullRequest.base.sha;
const head = pullRequest.head.sha;
const branch = pullRequest.head.ref;
const title = pullRequest.title ?? "";
const body = pullRequest.body ?? "";

const changed = parseChangedFiles(base, head);
const files = changed.map(({ path }) => path);
const addedHandoffs = changed
  .filter(
    ({ status, path }) =>
      status === "A" && path.startsWith("docs/handoffs/") && path.endsWith(".md"),
  )
  .map(({ path }) => path);
const changedBriefs = changed
  .filter(
    ({ status, path }) =>
      ["A", "M"].includes(status) &&
      path.startsWith("docs/briefs/") &&
      path.endsWith(".md"),
  )
  .map(({ path }) => path);

const commits = parseCommits(base, head);
const violations = [
  ...checkBranchName(branch),
  ...checkPullRequestTitle(title),
  ...checkCommitMessages(commits),
  ...checkPullRequestTaskConsistency(title, commits),
  ...checkProtectedPathCombination(files),
  ...checkPullRequestBody(body, addedHandoffs),
];

for (const handoff of addedHandoffs) {
  const text = showFile(head, handoff);
  if (text === null) {
    violations.push(
      violation("pr-handoff-read", "Could not read added handoff at the PR head.", handoff),
    );
  } else {
    violations.push(...checkHandoffFormat(text, handoff));
  }
}

for (const brief of changedBriefs) {
  const text = showFile(head, brief);
  if (text === null) {
    violations.push(
      violation("pr-brief-read", "Could not read changed brief at the PR head.", brief),
    );
  } else {
    violations.push(...checkBriefFormat(text, brief));
  }
}

const briefPath = body.match(/docs\/briefs\/[A-Za-z0-9._/-]+\.md/u)?.[0];
if (briefPath !== undefined) {
  const briefText = showFile(head, briefPath);
  if (briefText === null) {
    violations.push(
      violation(
        "brief-missing",
        "The pull request body links a brief that is not present at the PR head.",
        briefPath,
      ),
    );
  } else {
    violations.push(...checkFilesWithinBrief(files, briefText, briefPath));
  }
}

if (violations.length) {
  console.error("Pull request agent rule checks failed:");
  for (const item of violations) {
    console.error(
      `- [${item.check}] ${item.path === undefined ? "" : `${item.path}: `}${item.message}`,
    );
  }
  process.exitCode = 1;
} else {
  console.log(
    `Pull request agent rule checks passed (${files.length} changed files, ${addedHandoffs.length} added handoff).`,
  );
}
