# Handoff: fix/get-project-confirmed-schema

Date: 2026-12-07   Role: Lead Engineer / Orchestrator   Model: Neon (`gemini-4-neon`)   Branch: `fix/get-project-confirmed-schema`   PR: pending

## Done
1. Added optional `confirmed_by` and `confirmed_at` string properties to `GET_PROJECT_OUTPUT_SCHEMA.properties.instructions.items.properties` in `src/tools/schemas.ts`, fixing the latent v0.2.3 bug where `get_project` returned `INTERNAL` whenever a project had a user-promoted agent instruction (D-85).
2. Recorded `D-96` in `DECISIONS.md` explaining the bug fix and the intentional update to `tests/compat/golden/mcp-tools.golden.json`.
3. Regenerated `tests/compat/golden/mcp-tools.golden.json` and updated `tests/compat/upgrade.compat.test.ts` to assert `get_project(alpha)` succeeds with brief, promoted instruction (`confirmed_by`/`confirmed_at`), and handoff intact.
4. Updated `CHANGELOG.md` under `Unreleased`.

## Not done
None.

## Tests run
- `pnpm typecheck`: pass
- `pnpm lint`: pass
- `pnpm check:rules`: pass (315 tracked files)
- `pnpm test -- --maxWorkers=2`: pass (67/67 files, 717 passed, 11 skipped)

## Heavy commands skipped
None.

## Risks
- Purely additive output schema relaxation (`confirmed_by` and `confirmed_at` remain optional), so existing MCP clients remain compatible and previously broken `get_project` calls on projects with promoted instructions now succeed.

## Next step
Open PR, verify CI passes on Windows and Linux (Node 22 & 24), squash-merge to `main`, then integrate PR 5 (`feat/continue-and-handoffs`) and PR 9 (`feat/zero-friction-install`).
