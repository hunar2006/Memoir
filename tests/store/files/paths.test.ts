import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  memoryFilePath,
  projectDir,
  projectsDir,
  resolveStorePath,
  reviewDir,
  reviewFilePath,
  tempFilePath,
} from "../../../src/store/paths.js";
import { MemoryFormatError } from "../../../src/store/types.js";

const SAMPLE_ID = "01JF8ZQ3M4N5P6R7S8T9V0W1X2";

describe("store path resolution", () => {
  const fakeHome = path.resolve(path.sep, "fake-home", "user");

  it("defaults to <homedir>/Memoir when MEMOIR_HOME is unset", () => {
    expect(resolveStorePath({}, fakeHome)).toBe(path.join(fakeHome, "Memoir"));
    expect(resolveStorePath({ MEMOIR_HOME: undefined }, fakeHome)).toBe(
      path.join(fakeHome, "Memoir"),
    );
  });

  it("treats empty MEMOIR_HOME as unset", () => {
    expect(resolveStorePath({ MEMOIR_HOME: "" }, fakeHome)).toBe(
      path.join(fakeHome, "Memoir"),
    );
    expect(resolveStorePath({ MEMOIR_HOME: "   " }, fakeHome)).toBe(
      path.join(fakeHome, "Memoir"),
    );
  });

  it("resolves a relative MEMOIR_HOME with path.resolve without touching disk", () => {
    const relative = path.join("custom", "memoir-store");
    expect(resolveStorePath({ MEMOIR_HOME: relative }, fakeHome)).toBe(
      path.resolve(relative),
    );
  });

  it("uses an absolute MEMOIR_HOME directly", () => {
    const absolute = path.resolve(path.sep, "custom", "memoir-store");
    expect(resolveStorePath({ MEMOIR_HOME: absolute }, fakeHome)).toBe(
      absolute,
    );
  });
});

describe("memory and review paths", () => {
  const storePath = path.resolve(path.sep, "tmp", "memoir-store");

  it("builds project, memory, review, and temp paths using path APIs", () => {
    expect(projectsDir(storePath)).toBe(path.join(storePath, "projects"));
    expect(projectDir(storePath, "palizade")).toBe(
      path.join(storePath, "projects", "palizade"),
    );
    expect(memoryFilePath(storePath, "palizade", SAMPLE_ID)).toBe(
      path.join(storePath, "projects", "palizade", `${SAMPLE_ID}.md`),
    );
    expect(reviewDir(storePath)).toBe(path.join(storePath, "review"));
    expect(reviewFilePath(storePath, SAMPLE_ID)).toBe(
      path.join(storePath, "review", `${SAMPLE_ID}.md`),
    );

    const target = memoryFilePath(storePath, "palizade", SAMPLE_ID);
    expect(tempFilePath(target)).toBe(
      path.join(storePath, "projects", "palizade", `${SAMPLE_ID}.md.tmp`),
    );
  });

  it("rejects invalid slugs and ids before building paths", () => {
    expect(() => projectDir(storePath, "..")).toThrow(MemoryFormatError);
    expect(() => projectDir(storePath, "con")).toThrow(MemoryFormatError);
    expect(() => projectDir(storePath, "a/b")).toThrow(MemoryFormatError);
    expect(() => memoryFilePath(storePath, "palizade", "bad-id")).toThrow(
      MemoryFormatError,
    );
    expect(() => reviewFilePath(storePath, "../evil")).toThrow(
      MemoryFormatError,
    );
  });
});
