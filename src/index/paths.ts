import path from "node:path";

export const INDEX_DIR_NAME = ".index";
export const INDEX_FILE_NAME = "index.sqlite";

export function indexDir(storePath: string): string {
  return path.join(storePath, INDEX_DIR_NAME);
}

export function indexFilePath(storePath: string): string {
  return path.join(indexDir(storePath), INDEX_FILE_NAME);
}

export function memoryRelativePath(project: string, id: string): string {
  return path.posix.join("projects", project, `${id}.md`);
}
