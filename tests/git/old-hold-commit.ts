import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

/** Commits a held note the way older Memoir versions did. Nothing in src writes this now. */
export function commitOldHold(
  store: string,
  input: {
    filePath: string;
    writer: string;
    id: string;
    project: string;
    flags: readonly string[];
  },
): string {
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-C",
        store,
        "-c",
        `user.name=${input.writer}`,
        "-c",
        `user.email=${input.writer}@memoir.invalid`,
        "-c",
        "core.autocrlf=false",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { encoding: "utf8" },
    ).trim();
  if (!existsSync(path.join(store, ".git"))) git("init", "-q");
  const file = path.relative(store, path.resolve(store, input.filePath));
  git("add", "--", file);
  const message = [
    `hold(${input.writer}): ${input.id} to review [review]`,
    "",
    `writer: ${input.writer}`,
    `project: ${input.project}`,
    "status: review",
    `flags: ${input.flags.join(", ")}`,
  ].join("\n");
  git("commit", "-q", "-m", message, "--", file);
  return git("rev-parse", "HEAD");
}
