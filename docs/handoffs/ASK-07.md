# Handoff: ASK-07 Browser checks

Date: 2026-12-11   Role: Browser QA   Model: Gemini 4 Neon in Antigravity   Branch: feat/ask integration

## Done
Verified the real loopback session, production assets, unchanged Content Security Policy and Atkinson fonts on Windows. Reviewed six screenshots in two passes. The final set shows the demo, 390 pixel window, an empty store, no provider, streaming and provider failure. PNGs are local review artifacts. No tokens or screenshots are published to the repository.

## Not done
The offline, stream and failure screenshots use controlled provider responses. They do not verify a live cloud provider.

## Tests run
| Check | Result |
|---|---|
| `node tests/ask/states.mjs` with demo, empty, offline, stream and error | No JS exceptions, CSP violations or horizontal page overflow |
| Inspect, decision history, return home, Escape in settings | Passed |
| Switch from a saved cloud provider to local without saving | The browser probe blocked question submission |
| Stop with the first card on screen | QA found an immediate second submission at 060a53a. Separate button keys and prevented default in 1a6f0dd. The orchestrator ran the stop probe on the production build and the same question and first card remained. |

## Heavy commands skipped
No heavy jobs assigned to the browser reviewer.

## Spec or decision gaps
None.

## Risks
The longer Git status on a fresh empty store may wrap the header to two rows. Narrow tab navigation scrolls horizontally inside the header.

## Next step
Compare the candidate against the Windows checklist before tagging.
