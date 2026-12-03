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
import {
  MEMORY_REJECTION_CODES,
  MemoryFormatError,
} from "../../../src/store/types.js";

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

  it("rejects invalid slugs and ids before building paths with structured codes and no echoed input", () => {
    const cases: readonly [() => unknown, string, string, string][] = [
      [
        () => projectDir(storePath, ".."),
        MEMORY_REJECTION_CODES.INVALID_PROJECT,
        "project",
        "..",
      ],
      [
        () => projectDir(storePath, "con"),
        MEMORY_REJECTION_CODES.RESERVED_PROJECT,
        "project",
        "con",
      ],
      [
        () => projectDir(storePath, "a/b"),
        MEMORY_REJECTION_CODES.INVALID_PROJECT,
        "project",
        "a/b",
      ],
      [
        () => memoryFilePath(storePath, "palizade", "bad-id"),
        MEMORY_REJECTION_CODES.INVALID_ID,
        "id",
        "bad-id",
      ],
      [
        () => reviewFilePath(storePath, "../evil"),
        MEMORY_REJECTION_CODES.INVALID_ID,
        "id",
        "../evil",
      ],
    ];

    for (const [fn, expectedCode, expectedField, rejectedValue] of cases) {
      let thrown: unknown;
      try {
        fn();
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(MemoryFormatError);
      const err = thrown as MemoryFormatError;
      expect(err.code).toBe(expectedCode);
      expect(err.field).toBe(expectedField);
      expect(err.message).not.toContain(rejectedValue);
      expect(JSON.stringify(err.rejection)).not.toContain(rejectedValue);
    }
  });
});
