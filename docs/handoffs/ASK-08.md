# Handoff: ASK-08 Independent security review

Date: 2026-12-11   Role: Reviewer   Model: Opus 5.5   Branch: feat/ask integration

## Done
Opus requested changes on 228829b and approved the fixes at 060a53a. The parser rejects a second OpenUI message, a pending provider edit blocks submission, and the package carries the seven bundled libraries' notices. The browser build removes OpenUI telemetry and direct fetch. The review also checked session guards, bounded retrieval, keys, disclosure, confirmations and demo isolation.

## Not done
The review was static. The reviewers did not run provider evaluations.

## Tests run
The orchestrator ran the 32 focused safety, UI and compatibility tests and the browser provider switch probe. All passed. Package inspection verified the notices, bundled assets, prompt and compiled demo.

## Heavy commands skipped
None assigned to the reviewer.

## Spec or decision gaps
None.

## Risks
Opus identified two recovery cases after indexing without Git. Commit f0102ca sends untracked review markers through external adoption and verifies previously committed dismissals again on retry. Both regression tests passed. Neon approved the changes at b5e209a.

## Next step
Track the recovery checks and CI results in the integration handoff.
