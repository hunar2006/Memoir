import { expect, it } from "vitest";
import { isSqliteExperimentalWarning } from "../../src/cli/warnings.js";

it("matches only Node's SQLite experimental warning", () => {
  const sqlite =
    "SQLite is an experimental feature and might change at any time";
  expect(isSqliteExperimentalWarning(sqlite, "ExperimentalWarning")).toBe(true);
  expect(
    isSqliteExperimentalWarning(sqlite, { type: "ExperimentalWarning" }),
  ).toBe(true);
  const error = Object.assign(new Error(sqlite), {
    name: "ExperimentalWarning",
  });
  expect(isSqliteExperimentalWarning(error)).toBe(true);

  expect(isSqliteExperimentalWarning(sqlite, "DeprecationWarning")).toBe(false);
  expect(
    isSqliteExperimentalWarning(
      "Type Stripping is an experimental feature",
      "ExperimentalWarning",
    ),
  ).toBe(false);
});
