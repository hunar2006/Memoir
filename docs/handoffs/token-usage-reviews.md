# Token usage reviews (Astra and Fable)

Date: 2026-12-08. Two independent reviews of the token plan, kept as written apart from link paths. What was adopted is in D-107.

## Astra

**Optimize the first useful project read before shrinking the tool catalog.** Memoir already has a case where a smaller reply loses the current brief, and another where one read costs more than the entire catalog in either channel alone.

1. **Diagnosis.** On main `2232ec0`, the four definitions measured about **2,210 tokens**, plus **106** for server instructions, using `o200k_base`; Claude Code and Cursor document on-demand tool discovery, so that total cannot be charged to every session. On a synthetic project with 64 notes of 500 characters each, one default `get_project` returned 50 notes and used **6,928 tokens as text or 7,305 as structured JSON**. Replies are the larger demonstrated opportunity on busy projects; the typical user’s call frequency is still unknown. [Claude Code tool search](https://code.claude.com/docs/en/mcp#scale-with-mcp-tool-search) · [Cursor context discovery](https://cursor.com/blog/dynamic-context-discovery)
2. **Output schemas.** Keep them for v0.3 and retain strict server-side validation. Removing every output schema still leaves about **935 tokens** with instructions, above the proposed 800, and costs downstream parsers a machine-readable contract that Memoir’s SDK tests exercise. MCP makes these schemas optional, but Memoir’s own spec promises them; revisit that promise if a client trace shows a meaningful saving. [MCP tools specification](https://modelcontextprotocol.io/specification/2025-11-25/server/tools#structured-content) · [SPEC.md](../../SPEC.md:202) · [SDK contract test](../../tests/tools/sdk.test.ts:155)
3. **Dual channel.** Keep each channel independently useful, with the same answer, stored-data notice, writer, flagged status and explicit distinction between user rules and tool suggestions. Codex’s direct-call implementation prefers `structuredContent` when available, so a pointer there can hide a complete text answer; Memoir currently puts the explicit suggestions heading only in rendered text. Before changing either channel, use a harmless fixture with a distinct marker in each representation and check what each installed app’s model can report. [Codex implementation](https://github.com/openai/codex/pull/2594) · [get-project.ts](../../src/tools/get-project.ts:90)
4. **Summary-first replies.** For project startup, return the actual brief, applicable rules and attributed branch handoff once, then preview ordinary recent notes within a total size budget; `continue --short` already offers a 1,500-character starting point. For search, return short hits whole and show the matching passage from long hits, with enough surrounding text to answer the query. Titles alone are premature because notes have no title field and the four MCP tools offer no exact-ID body lookup; add permission-checked batch retrieval before making callers depend on it. [Tool schemas](../../src/tools/schemas.ts:57) · [continue.ts](../../src/cli/continue.ts:37)
5. **Missing waste.** In the existing `alpha` fixture, `get_project` prints the selected handoff **twice in text** and repeats both the brief and handoff in structured JSON. Yet with `limit: 1`, the text channel **loses the current brief entirely** because it only appears when that note lands on the page. Give the brief and handoff dedicated slots in both channels, deduplicate recent notes by ID, and preserve the IDs and provenance that make results usable. [get-project.ts](../../src/tools/get-project.ts:90) · [Compatibility fixture](../../tests/compat/golden/mcp-tools.golden.json)
6. **Order.** Start with **5** to capture sizes and answer quality, then **3** to fix the missing brief, duplicate bodies and oversized pages. Do **1** selectively where a client actually loads the material, and pursue **2** only if an app demonstrably forwards both channels. For **4**, test default supersession filtering now and defer the merge feature until duplicate hits show up in real use. [Index filtering](../../src/index/memory-index.ts:375)
7. **CI guardrail.** Measure the catalog, instructions, hook, skill and each reply channel separately, before golden normalization shortens IDs or cursors; use a pinned tokenizer or a clearly labeled byte budget. I’d start with a **10% growth ceiling** on fixed fixtures, then target **2,000 tokens per channel** for the compact busy-project startup and **500 per channel** for the existing two-hit search, which measured **192 text / 255 structured**. Require the expected fact, branch next step and trust labels to survive in **one call** on the common-case fixtures; a smaller reply that fails those assertions fails CI. [Compatibility harness](../../tests/compat/mcp-tools.compat.test.ts:73) · [Snapshot normalization](../../tests/compat/helpers.ts:275)

I verified these measurements over MCP stdio on Windows with synthetic stores and one tokenizer. Installed-app payloads, billed tokens and real-user follow-up rates remain unmeasured. [Review handoff](../../docs/handoffs/token-usage-review.md)

## Fable

Overall: the plan is sound and the order is mostly right. Three things need fixing: the 2,000-token budget ignores that the pinned slots alone can exceed it, previews are scheduled before the tool that makes them safe, and the largest waste on real stores is probably per-note metadata, which nobody measured.

I read origin/main at 2232ec0 and Astra's note in token-usage-review.md. I ran no tokenizer and no tests, so every token figure of mine below is an estimate.

Answers
1. Order. Mostly right, with two moves.

Marker test into step 1. It decides whether the two channels are a doubling at all and which channel's bugs matter per app. It is a canary string per channel and one headless prompt in Claude Code and Codex.
Batch retrieval before any preview. Step 2 as written ships previews in get_project before step 4 exists. Either merge step 4 into step 2 or ship step 2 with no previews (see 3).
2. get_project shape. In priority order:

The notice and trust labels.
User rules, project then global, whole.
The current branch handoff, whole.
The brief.
Tool suggestions.
Recent notes, newest first, whole, until the budget runs out.
One footer line: counts, how many notes were not shown, and the cursor.
Drop the project-wide writers and tags arrays from the default reply. The budget needs a rule for pinned content:

Briefs and rules are capped at 1,500 characters each (about 375 tokens), but the number of user rules is unbounded.
Handoffs had no cap beyond the 8,000-character note limit when I read save-memory.ts two days ago, so one handoff can be about 2,000 tokens alone. Verify on main in save-memory.ts.
Rule to adopt: pinned slots are never dropped, the budget applies to recent notes with a floor of about 3 notes, and handoffs get a save-time cap of about 2,000 characters.
3. Previews. Do not preview in get_project at all: include whole notes or omit them. A truncated note costs tokens and can still lose the fact, which is your stated definition of a loss. If you must preview, cut at a sentence or word boundary around 240 characters and append the id and the remaining length. Do not cut by relevance to the branch; there is no deterministic signal for it and no cheap check.

4. Budgets and gates.

Tokenizer or bytes: tokenizer, as a dev dependency only (it needs Hunar's OK and a decision entry). Bytes under-weight the things that cost most here: ULIDs, ISO timestamps, JSON punctuation and regex patterns.
Search budget: 500 is too loose. Measured is 192 and 255, so 500 lets the reply double unnoticed. Pin each surface at measured plus 10%.
Startup budget: 2,000 is reasonable, but the server has no tokenizer at runtime. Enforce a character budget in code (about 6,500) and verify in tokens in CI.
Quality gate: right, as plain string assertions per channel. Add the hostile fixtures: a brief older than 50 notes, limit: 1, an 8,000-character handoff, 50 suggestions, a flagged rule, and an other-branch handoff.
5. Dual channel. Keep both complete until the marker test. The safe saving available now is deduplication by id inside each channel, which step 2 already does. If the test shows any app forwards both, your real startup budget is 4,000, not 2,000.

6. Blind spots.

Per-note metadata. renderMemory in render-memory.ts emits a 26-character id, project, writer, full ISO timestamp, status and a 12-character commit on every record. I estimate about 30 tokens each, so roughly 1,500 on a 50-note reply. In get_project, project is constant and status is nearly always active. Emitting status only when flagged, a date instead of a timestamp, and the commit only on the handoff would save perhaps 15 tokens a note. Whether this needs a schema change is covered under "What else matters".
Structured channel. The schema requires tags: [], flags: [], project and status on every record, so the same trim there is a SPEC change.
Over-escaping. escapeText turns every " and > in a note body into &quot; and &gt;. Only < and & need escaping to protect the <memory> wrapper. Code-heavy notes pay for this and read worse.
The write side. No reply trim beats a shorter note. The skill asks for one sentence, but nothing enforces or warns. A LONG warning on saves over about 600 characters would be cheap, alongside the handoff cap.
list_memories. A 120-character preview is about 30 tokens under about 40 tokens of metadata, so the envelope outweighs the payload.
Duplicated instructions. The server instructions are repeated verbatim as the skill's first paragraph (a test keeps them identical), so an app that loads both pays about 106 tokens twice. That text also still says Memoir "is not read at the start of a session", which the hook now contradicts.
Global rules twice. They arrive through the hook and again in get_project. The server cannot know the hook ran, so I would leave it.
7. Disagreements with Astra.

The catalog figure is probably overstated. The 2,210 includes output schemas. Anthropic's and OpenAI's tool formats carry only a name, description and input schema, so an app would have to inline the output schema somewhere for the model to pay for it. If none does, the real catalog is closer to 935 and step 5 matters even less. This is unverified per app; a request capture or the marker test settles it.
The fixture is not representative. Uniform 500-character notes make bodies dominate. The skill asks for one sentence, at which size metadata is about half the reply and the priorities change. I looked for a real store on this machine to check and found none. Measure the length distribution on yours before fixing budgets.
Bug 3 is half right. structuredContent.instructions already carries writer, confirmed_by and confirmed_at, so the split is derivable. What is missing is an explicit label. Add a kind: "rule" | "suggestion" field per item rather than restructuring.
o200k_base is not Claude's tokenizer, and several of your target apps run Claude models. Treat the numbers as a relative index, not billed tokens.
Bugs 1 and 2 I confirmed in get-project.ts: the text has no brief slot, and the handoff is printed above the records and again inside them. I did not read index.getProject, so the claim that the structured notes list repeats the brief and handoff is unverified by me.

What else matters
Search passages (step 3). FTS5's built-in snippet() gives a match-centred passage for free. Whether the persistent index stores content in a form that supports it needs checking in memory-index.ts; I only saw the temporary scoped table.
Batch retrieval (step 4). Add an optional ids input to an existing tool rather than a fifth tool. D-06 fixes the count at four, and a new tool costs a few hundred catalog tokens against roughly 30 for one parameter.
Contract changes. Step 2 and the escaping fix are text-only, so they need no schema change. I have not checked whether SPEC 8 pins the <memory> attribute set, which the metadata trim would touch. Anything touching the structured records needs a decision entry and new goldens, so batch those into one change.
