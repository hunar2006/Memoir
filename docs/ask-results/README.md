# Ask screen measurements

The 40 questions in [questions.json](../../tests/ask/questions.json) specify a first data component and a project, including an empty project when the answer should cover all projects. A screen must parse and match both fields to score. The test uses submitted questions, the real local server, OpenUI and the browser. Shortcut answers and the offline fallback earn no credit. [Raw results](local.json) include every measured question and its first card.

| Ollama model | Questions | Parsed | Right screen | Median first paint | 95th percentile |
|---|---:|---:|---:|---:|---:|
| qwen3:8b | 40 | 40 (100%) | 33 (82.5%) | 1.96 s | 1.97 s |
| qwen3:1.7b | 40 | 35 (87.5%) | 25 (62.5%) | 1.96 s | 2.00 s |
| qwen3:4b | 13 of 40 | 0 | 0 | unavailable | unavailable |

Qwen3 8B met the local 80% target. Its first question took 9.55 seconds including model startup. It missed questions about writers, decisions, next steps, held notes, recent saves, the scope of duplicates and proposing a rule. The 4B run stopped early after 13 unparseable outputs. Its result is partial. No crash was observed. OpenUI Cloud needs an API key. Its 90% target is unverified.

These are development measurements with a tuned prompt on fictional data, taken on Windows with 32 GB RAM and a GeForce RTX 5070 Ti Laptop GPU. The previews use two animation frames after the first data card appears, including browser scheduling and any model load. The preview browser often delivered frames about one second apart. Times measure a visible card shell, which can still be fetching its data. No first card position changes were sampled after paint. This cannot exclude changes between frames or on other machines.

## Repeat the measurement

1. Run `pnpm build` and then `node tests/ask/fixture.mjs qwen3:8b`. To evaluate a cloud provider, supply `OPENUI_API_KEY` to the process privately and run `node tests/ask/fixture.mjs openui`. Never paste a key into the browser console.
2. Open the printed one time URL in an active browser tab. Verify the fictional demo badge. The fixture creates its own notes, index and configuration and expires after ten idle minutes.
3. In a browser developer tools snippet, paste [measure.mjs](../../tests/ask/measure.mjs) without the `export` keyword. Pass the contents of the questions file as an array to `measure` and await its result. Keep the tab visible and leave it alone while submitting. The harness asks each question sequentially and performs no card actions.
4. Compute rates using all attempted questions. Sort the non null paint values in milliseconds. Report the middle value and the 95th percentile by nearest rank. Check the first result separately for a cold start. Stop the fixture with Ctrl+C.
