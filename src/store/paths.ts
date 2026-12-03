import os from "node:os";
import path from "node:path";
import { validateId } from "./id.js";
import { MemoryFormatError } from "./types.js";
import { validateSlug } from "./validate.js";

export function resolveStorePath(
  env: Readonly<Record<string, string | undefined>> = process.env,
  homeDir: string = os.homedir(),
): string {
  const configured = env.MEMOIR_HOME;
  if (configured === undefined || configured.trim() === "") {
    return path.join(homeDir, "Memoir");
  }
  return path.resolve(configured);
}

export function projectsDir(storePath: string): string {
  return path.join(storePath, "projects");
}

export function projectDir(storePath: string, slug: string): string {
  const slugError = validateSlug(slug);
  if (slugError !== null) {
    throw new MemoryFormatError(slugError);
  }
  return path.join(storePath, "projects", slug);
}

export function memoryFilePath(
  storePath: string,
  slug: string,
  id: string,
): string {
  const idError = validateId(id);
  if (idError !== null) {
    throw new MemoryFormatError(idError);
  }
  return path.join(projectDir(storePath, slug), `${id}.md`);
}

export function reviewDir(storePath: string): string {
  return path.join(storePath, "review");
}

export function reviewFilePath(storePath: string, id: string): string {
  const idError = validateId(id);
  if (idError !== null) {
    throw new MemoryFormatError(idError);
  }
  return path.join(reviewDir(storePath), `${id}.md`);
}

export function tempFilePath(targetPath: string): string {
  return path.join(
    path.dirname(targetPath),
    `${path.basename(targetPath)}.tmp`,
  );
}
