# Handoff notes

Every task ends with a handoff note (AGENTS.md rule 9), saved as `docs/handoffs/<TASK-ID>.md`. This folder is gitignored apart from this file, so notes stay on your computer and never go public. If a task takes more than one session, add `<TASK-ID>-2.md` and so on.

Keep it short. Facts only; no restating the brief.

## Template

```markdown
# Handoff: <TASK-ID> <title>

Date: YYYY-MM-DD   Role: <role>   Model: <model>   Branch: <branch>   PR: <link>

## Done
1. What now works, in one line each.

## Not done
1. What is left, and why.

## Tests run
| Command | Result |
|---|---|
| `<command>` | pass / fail (n of m) |

## Heavy commands skipped
Commands that needed the owner's OK and did not run (or "none").

## Spec or decision gaps
OPEN QUESTIONs hit, or places where code had to assume something (or "none").

## Risks
Anything a reviewer or the next task should check.

## Next step
The single next thing to do.
```
