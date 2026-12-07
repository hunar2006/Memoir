# Handoff: setup access display and scoped defaults

Date: 2026-12-07
Branch: feat/setup-access

## Done
- Setup prints each detected app's read/write access before writing configs.
- New setup stores default to write access for the current project and read access for that project plus `global`; when no project is detected they still read `global` but write nothing. `--full-access` preserves wildcard access.
- `permissions.yaml` entries may use `write_projects` to narrow writes independently of reads.
- Existing permissions files are explicitly reported as unchanged.

## Not done
- `memoir init` behavior is unchanged and still creates full-access entries.

## Tests
- `pnpm vitest run tests/permissions/parse.test.ts tests/cli/setup.test.ts tests/permissions/tools.test.ts`: passed, 71 tests.
- `pnpm typecheck` and `pnpm lint`: passed.

## Heavy commands skipped
- None. An earlier full suite passed: 62 files, 698 tests passed, 11 skipped; the final access-default fix is covered by focused tests and CI.

## Risks / next step
- Review the version-1 additive `write_projects` format and setup's current-project detection.
