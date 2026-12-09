# Channel test: what each app's model sees

Every read result is sent twice: as text and as `structuredContent` (D-33). This test finds out which one each app actually puts in front of the model. If an app forwards both, every read costs double and its real budget is twice the per channel number in `tests/compat/token-budget.test.ts` (D-107).

It needs no code change, because each channel already holds something the other does not:

| Only in text | Only in `structuredContent` |
|---|---|
| The first line, ending `N results.` | `counts.active`, the number of active notes |
| `git_commit` cut to 12 characters | `git_commit` in full (40 characters) |

## Steps

1. Make sure the project has at least one note saved with git available, so notes carry a commit.
2. In each app (Claude Code, Codex, Cursor, Claude Desktop), start a new session and send:

   ```text
   Call Memoir's get_project for <project>. Do not summarise. Reply with exactly three lines:
   1. The number just before the word "results" in the first line of the result, or NONE.
   2. The value of counts.active, or NONE.
   3. The newest note's git_commit exactly as you received it.
   ```

3. Record the answers below.

## Reading the answers

| Line 1 | Line 2 | Line 3 length | The model sees |
|---|---|---|---|
| a number | NONE | 12 | text only |
| NONE | a number | 40 | structured only |
| a number | a number | either | both: reads cost double |

A model can guess, so treat a NONE as a NONE only when the other lines agree.

## Results

Run by Astra on Windows, 2026-12-09, headless, against a throwaway store. A second run with independent random markers in each channel agreed: Claude Code returned only the structured marker, Codex returned both. Cursor and Claude Desktop are not tested yet.


| App | Version | Line 1 | Line 2 | Line 3 length | Sees |
|---|---|---|---|---|---|
| Claude Code | 2.1.340 (Opus 5.5) | NONE | 6 | 40 | structured only |
| Codex CLI | 0.174.0 | 3 | 6 | 40 | both: reads cost double |
| Cursor | | | | | |
| Claude Desktop | | | | | |
