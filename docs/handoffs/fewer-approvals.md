# Handoff: fewer approvals (D-84)

## Done
- Saves and imports never go to `review/`. A note at the review cutoff, or one that matched a label that forced review, is saved `flagged` with its labels.
- Briefs and instructions from any tool apply at once. They count unless the writer is `external`.
- `get_project` and `memoir context` mark flagged instructions `(project, flagged)`; the `instructions` output carries `status`.
- `memoir ui` Projects shows each instruction with its writer, a Flagged chip and a Check why button, flags the brief, and marks projects that have flagged rules.
- The indexer accepts a review scoring note stored `flagged`; an `active` note edited outside Memoir that now scores at review is still held.
- Skill, README, docs/cli.md, CHANGELOG and D-84 updated.

## Not done
- The approval record (`approvals.yaml`, `createApprovalChecker`) is still wired in but no longer decides anything. It can be removed in a cleanup.
- The Review view and `memoir approve` stay for notes held before this change.

## Tests run
- Typecheck, lint, the full Vitest suite in the cloud workspace (658 passed, 7 skipped). New: tests/ui/projects-flagged.test.ts.

## Heavy commands skipped
- None on the owner's machine.

## Risks
- An attack written into an instruction by a tool now applies right away, marked flagged. Agents are told to check with the user before following a flagged one; whether they do depends on each tool.
