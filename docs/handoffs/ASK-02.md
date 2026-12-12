# Handoff: ASK-02 Ask provider settings, retrieval, and SSE streaming

Date: 2026-12-11   Role: Implementation sub-agent   Model: gemini-4-neon-high   Branch: feat/ask-provider   PR: none (parent integrates routes and prompt)

## Done
1. Implemented `createAsk` in `src/ui/ask/index.ts` exporting `{ settings, configure, stream }`, `AskError`, `PROVIDER_DEFAULTS`, `defaultAskConfigPath`, and public types with zero added runtime dependencies.
2. Implemented secure provider configuration in `src/ui/ask/settings.ts` with Ollama (`http://127.0.0.1:11434/v1`, `qwen3:8b`) and OpenUI Cloud (`https://api.thesys.dev/v1`, `google/gemini-3.5-flash-free`) defaults, Ollama cloud host and `:cloud`/`-cloud` model blocking, HTTPS/loopback-only URL validation without credentials/query/fragments, non-leaking `PublicSettings`, automatic API key clearing on endpoint change, revision hashing with constant-time comparison, private atomic writes under user config dir (or `configPath`), and symlink/junction/hard-link/store-overlap rejection.
3. Implemented read-only bounded FTS retrieval and prompt assembly in `src/ui/ask/retrieval.ts` and `src/ui/ask/prompt.ts` with project detection, no held notes, preview-only records wrapped in `MEMORY_NOTICE` via `renderMemoryRecords` + `memoryDisplayPreview`, capped project list and counts (`MAX_PROJECTS_LISTED = 20`, `MAX_RETRIEVED_NOTES = 12`), and untrusted-data rules alongside `libraryPrompt`.
4. Implemented incremental OpenAI-compatible SSE-to-raw-`text/plain` chunked streaming in `src/ui/ask/stream.ts` using Node `fetch` with `redirect: "error"`, connect/idle/total timeouts, upstream/output byte caps, client-close abort propagation, backpressure handling, and clean handling of malformed/truncated responses.
5. Added focused synthetic tests in `tests/ui/ask-provider-settings.test.ts` and `tests/ui/ask-provider-stream.test.ts` covering settings, privacy, path security, synthetic retrieval, incremental SSE, client abort, pre-header error codes, timeouts, byte caps, and zero logging.

## Not done
1. Route wiring in `src/ui/server.ts`, UI page integration, and OpenUI library prompt construction (owned by parent task).

## Tests run
| Command | Result |
|---|---|
| `npx vitest run tests/ui/ask-provider-settings.test.ts tests/ui/ask-provider-stream.test.ts` | pass (18 of 18) |
| `npx tsc --noEmit` | pass |
| `npx tsc -p tsconfig.build.json --noEmit` | pass |
| `npx eslint src/ui/ask tests/ui/ask-provider-settings.test.ts tests/ui/ask-provider-stream.test.ts` | pass |
| `npx prettier --check src/ui/ask tests/ui/ask-provider-settings.test.ts tests/ui/ask-provider-stream.test.ts` | pass |
| `node scripts/check-agent-rules.mjs` | pass |

## Heavy commands skipped
Full test suite (`pnpm test`) and evaluation runs were skipped per AGENTS.md rule 8 and task instructions.

## Spec or decision gaps
1. Default models for `openrouter` (`google/gemini-2.5-flash`) and `openai` (`gpt-4.1-mini`) were chosen when `model` is omitted on `configure`, since only `ollama` and `openui` defaults were specified.
2. Fixed cloud presets (`openui`, `openrouter`, `openai`) require either an omitted `baseUrl` or the preset's canonical `baseUrl`; non-default URLs require `provider: "custom"`.
3. `AskOptions` accepts optional `timeouts` and `limits` overrides with safe production defaults (`connectMs: 15_000`, `idleMs: 30_000`, `totalMs: 120_000`, `maxUpstreamBytes: 2 MiB`, `maxOutputBytes: 512 KiB`) for deterministic testing.

## Risks
1. Parent integration in `src/ui/server.ts` must map pre-header `AskError.code` (`INVALID_INPUT` -> 400, `SETTINGS_CHANGED` -> 409, `PROVIDER_UNAVAILABLE` -> 502/503) and keep `server.ts` from sending a JSON body after `stream()` has sent headers (`res.headersSent === true`).
2. `stream()` sets `Content-Type: text/plain; charset=utf-8`; parent should keep existing security headers (`CSP`, `X-Content-Type-Options`, `Cache-Control`, etc.) on `res` before delegating.

## Next step
Wire `createAsk` into `src/ui/server.ts` behind the existing session/Origin/Host/Content-Type guards for `POST /api/ask/settings`, `POST /api/ask/configure`, and `POST /api/ask`.
