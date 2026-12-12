# Handoff: ASK-05 Integration and release readiness

Date: 2026-12-11   Role: Orchestrator   Model: Codex   Branch: feat/ask   Base: origin/main at c0b5df0

## Done
1. Ask is the default tab. The local home, shortcuts, reference cards, manual confirmations and temporary demo use the existing session API and unchanged CSP. Model requests go through the server to the selected destination.
2. Integrated the three builder commits and the demo worktree. Reviewed the changes to storage, Git, the index check and import path with Neon. Opus reviewed the whole feature. Neon approved the final recovery patch, Stop fix and protocol test at b5e209a. See ASK-06 through ASK-08.
3. Prepared the 0.4.0 package, release notes and [Windows checklist](../ask-windows-checklist.md). No tag or release was created.

## Not done
OpenUI Cloud could not be scored without an inference key. The 90% target remains unverified. Hosted checks and merge are tracked on the integration PR. Owner approval is required before pushing a tag or publishing. Version 0.3.0 remains unpublished.

## Tests run
| Check | Result |
|---|---|
| Local browser evaluations with fictional notes | Qwen3 8B parsed 40/40, selected 33/40, median 1.96 seconds to the first card. See [all model results](../ask-results/README.md). |
| Focused UI, MCP, red team, compatibility and safety seed | 32 passed on the integrated fixes. The seed test uses the repository's existing expected tiers. |
| Final recovery, protocol and safety checks | 40 passed, 1 skipped. Covered the Git recovery paths and sequential SDK comparison. |
| Windows full suite with two workers | 902 passed, 11 skipped across 89 files in 478 seconds on b5e209a. |
| Typecheck, lint, build and agent rules | Passed |
| Provider switching in the browser | Unsaved provider change blocked further submissions. |
| Demo with production CSP | Opened the replacement for a crossed out decision, canceled and confirmed review, merged duplicate notes using one original text. |
| Packaging | Inspected required assets and licenses, started the extracted 0.4.0 demo, confirmed a dismissal and reindexed without touching a separate sentinel store. |

## Heavy commands skipped
The owner allowed the dependency install, full suite and model comparison. Downloads were limited to Qwen3 1.7B and 4B. The 8B model was already available.

## Spec or decision gaps
D-108 through D-112 record the supplied decisions. Dismissals affect UI display only. Duplicate suggestions dismissed without merging are hidden for the current screen.

## Risks
Windows browser timing includes frame scheduling. The 4B run stopped after 13 invalid programs. No minimum RAM threshold was benchmarked. No API keys, real notes or screenshots enter the package.

## Next step
Verify the final PR checks and run the fictional cloud evaluation when an inference key is available.
