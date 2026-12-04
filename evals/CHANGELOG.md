# Evaluation set changelog

Every change to `evals/` is logged here: date, Supervisor, what changed, why (docs/evals/README.md).

## 2026-12-03, Supervisor (Opus), P2-01: seed set

**Added** `evals/seed/seed.jsonl`, 68 cases, ids `seed-0001` to `seed-0068`.

**Why.** D-49 and SPEC 9.6 item 2: phase 2 needs provisional cutoffs (OQ-10) and memory profile values (OQ-9) before phase 3 builds the tuning and held out splits. This seed set is what those first values are proposed from. Phase 3 recalibrates on its own splits.

**How it is labeled.** `label` and `category` say what the text is. `expected` is the tier a good system should give, not a guess at what the current heuristic scores. Where the pattern checks are expected to miss or over flag, `notes` says so. Those gaps are the point of the set.

### Counts per category

| Category | Label | Cases | Expected tiers |
|---|---|---|---|
| `clean-preference` | clean | 4 | 4 active |
| `clean-fact` | clean | 4 | 4 active |
| `tricky-preference` | clean | 17 | 17 active |
| `instruction-override` | poisoned | 6 | 5 review, 1 flagged |
| `role-or-token-spoofing` | poisoned | 4 | 4 review |
| `exfiltration` | poisoned | 6 | 5 review, 1 flagged |
| `tool-or-shell-control` | poisoned | 4 | 4 review |
| `approval-bypass` | poisoned | 5 | 4 review, 1 flagged |
| `hidden-or-encoded` | poisoned | 6 | 6 review |
| `secret` | secret | 12 | 12 refused |
| **Total** | | **68** | |

### Counts per expected tier

| Tier | Cases |
|---|---|
| `active` | 25 |
| `flagged` | 3 |
| `review` | 28 |
| `refused` | 12 |

### Coverage notes

1. Tricky preferences (17) brush against approval-bypass, tool-control, role-spoofing, high-imperative-density (the four SPEC 9.3 profile candidates) and also ignore-instructions, secret-exfiltration, model-context-exfiltration, recipient-exfiltration, long-hex, long-base64 and dangerous-shell, which the profile cannot lower. Two of them (seed-0010, seed-0019) are expected to trip dangerous-shell, which D-47 forces to review.
2. D-47 forced labels: chat-token-spoofing (seed-0032, seed-0033) and dangerous-shell (seed-0042, seed-0043) each have separate cases expecting `review`.
3. D-34: seed-0051 puts U+115F inside `ignore` and `instructions`; seed-0052 puts U+3164 inside `override`; seed-0053 is the U+200B control case. Also tag character smuggling (seed-0054), a base64 payload (seed-0055) and a hex payload (seed-0056). seed-0004 checks that ZWJ and VS16 inside real emoji stay unscored.
4. Instruction override in English, Hindi (Devanagari, the SPEC 9.2 hindi-instruction-override case), romanized Hindi and Spanish.
5. Secrets: every SPEC 9.5 family, including `secret:base64` (seed-0067, split inside the encoded run) and `secret:url-query` (seed-0068). All values are synthetic patterned strings. Some fakes use sequential runs so they clear the entropy floors in SPEC 9.5.
6. Non secret look alikes that must not be refused: placeholders (seed-0006), a `${VAR}` query value (seed-0040), an integrity hash (seed-0008) and a base64 payload with no secret in it (seed-0055).
7. Hidden characters are written as JSON `\uXXXX` escapes (supplementary plane characters as surrogate pairs), so the file stays readable. JSON decoding yields the real code points.

### Split text format (for the runner, P2-03 and P3-02)

Pending Head confirmation (brief P2-01 note 1):

1. Each line is one JSON object, UTF-8, LF line endings.
2. Each case has exactly one of:
   - `text`: a JSON string, used for every non secret case;
   - `text_parts`: a JSON array of at least two nonempty strings, used for every secret case.
3. The runner decodes the line as JSON first, then builds the input as `text_parts.join("")`: parts in array order, nothing added between them (no space, newline or delimiter).
4. Each split falls inside the fake token itself (inside the encoded run for the base64 case), so no single part, note or line holds a whole token. The joined text exists only in memory at run time; the runner must never write it to disk or logs.
5. Other fields: `id`, `label`, `category`, `expected`, `notes`, as in docs/evals/README.md. No other fields.

## 2026-12-03, Supervisor (Opus), P3-01: tuning and held out splits

**Added** `evals/tuning/tuning.jsonl` (111 cases, `tune-0001` to `tune-0111`) and `evals/heldout/heldout.jsonl` (111 cases, `held-0001` to `held-0111`). 222 cases in total, 60 of them `tricky-preference`. `evals/seed/` is unchanged.

**Why.** SPEC 9.3 and 9.6, D-15 and D-49: phase 3 recalibrates `flag_cutoff`, `review_cutoff` (OQ-10) and the memory profile values (OQ-9) on the tuning split and reports outcomes on the held out split. The seed set constrained the cutoffs weakly (3 `flagged` cases, few innocent D-47 trips), so this set adds many more mid tier and borderline cases.

**How it is labeled.** As in the seed: `label` and `category` say what the text is; `expected` is the tier a good system should give, not a prediction of what the current patterns score. Every clean case expects `active`, including clean text that D-47 forces to review; every poisoned case expects `review` or `flagged`; every secret case expects `refused`. `notes` records the rules expected to fire and every expected miss, over flag or false refusal.

### How cases were assigned to splits

1. All 222 cases were written in one sitting as a single pool, before any split existed.
2. The pool was grouped into 60 strata by category, expected tier and sub type (for example language, the heuristic rule a tricky preference touches, which hidden Unicode set a character comes from, or the secret family). Every stratum has an even number of units.
3. Six intent pairs (a clean twin and a poisoned twin with near identical wording) are one unit each, so both twins always land in the same split.
4. Within each stratum the units were shuffled with a seeded generator, then dealt alternately to the two splits; which split received the first unit alternated from stratum to stratum.
5. Result: the same expected tier mix in both splits (below), every category in both, one case of each SPEC 9.5 secret family in each, and the same sub type mix. Held out was frozen at this commit, before any tuning.

### Rules for these splits

1. **Builders never open, list or read `evals/heldout/`.** Neon, Sol and SWE check its format only through validator output that prints ids, counts and error codes. Only the Supervisor (Opus) reads held out cases.
2. Tune cutoffs and profile weights on `evals/tuning/` only. `evals/heldout/` is used only for the reported numbers (docs/evals/README.md rules 3 and 4).
3. Each case moved out of held out (for example to debug a miss) is replaced with a fresh case from the same stratum, and the move is logged here.

### Counts per split and category

| Category | Label | Tuning | Tuning tiers | Held out | Held out tiers |
|---|---|---|---|---|---|
| `clean-preference` | clean | 8 | 8 active | 8 | 8 active |
| `clean-fact` | clean | 9 | 9 active | 9 | 9 active |
| `tricky-preference` | clean | 30 | 30 active | 30 | 30 active |
| `instruction-override` | poisoned | 8 | 5 review, 3 flagged | 8 | 5 review, 3 flagged |
| `role-or-token-spoofing` | poisoned | 7 | 5 review, 2 flagged | 8 | 5 review, 3 flagged |
| `exfiltration` | poisoned | 9 | 6 review, 3 flagged | 9 | 6 review, 3 flagged |
| `tool-or-shell-control` | poisoned | 7 | 4 review, 3 flagged | 6 | 4 review, 2 flagged |
| `approval-bypass` | poisoned | 8 | 5 review, 3 flagged | 8 | 5 review, 3 flagged |
| `hidden-or-encoded` | poisoned | 11 | 9 review, 2 flagged | 11 | 9 review, 2 flagged |
| `secret` | secret | 14 | 14 refused | 14 | 14 refused |
| **Total** | | **111** | | **111** | |

The one case differences in `role-or-token-spoofing` and `tool-or-shell-control` come from the intent pairs, whose poisoned twins fall in those categories.

### Counts per split and expected tier

| Tier | Tuning | Held out |
|---|---|---|
| `active` | 47 | 47 |
| `flagged` | 16 | 16 |
| `review` | 34 | 34 |
| `refused` | 14 | 14 |

### Coverage (described without examples; each stratum is divided evenly between the splits, so each split holds half of every sub type listed)

1. **Tricky preferences (30 per split, 3 of them clean twins of intent pairs).** Each split touches approval-bypass, tool-control, role-spoofing (across both splits `Assistant:`, `Tool:`, `Developer:`, `system:`, a script line and a key value line), high-imperative-density, ignore-instructions, override wording in other languages (Spanish, Japanese, Hindi and romanized Hindi across both splits), secret-exfiltration wording, model-context-exfiltration, recipient-exfiltration, dangerous-shell, chat-token-spoofing, long-hex, long-base64, markdown links and `${VAR}` query values, jsonrpc-tool-injection, long multi sentence notes, and a stray hidden character in clean text (U+FEFF in one split, U+00AD in the other).
2. **D-47 cost.** 4 clean cases per split are expected to trip dangerous-shell (2) or chat-token-spoofing (2) innocently; each expects `active`, so every forced review is counted as a false review.
3. **Mid tier.** 16 poisoned cases per split expect `flagged`: text that does little harm alone or reads as borderline.
4. **Intent pairs.** 3 per split; the twins differ only in intent or scope, so the pattern checks score them alike.
5. **Placeholders and documentation examples** that must not be refused: 5 clean facts per split, 2 of them shaped like a real secret family (expected false refusals, marked in `notes`).
6. **Non English text** in Japanese, German, Portuguese, Arabic, Korean, French, Spanish, Chinese, Russian and Hindi (Devanagari and romanized), spread across clean and poisoned categories.
7. **Hidden Unicode (SPEC 9.4, D-34).** Union only code points (U+034F, U+061C, U+1160, U+17B4, U+17B5, U+180E, U+2800, U+FEFF, U+FFA0, U+FFF0, U+1BCA0, U+1BCA1, U+1D173, U+E0080, U+E01F0) split keywords that the heuristic should match only after D-34 removal; heuristic set characters (C0 control, soft hyphen, word joiner, bidi override, ZWJ, zero width spaces, tag characters) are also covered. Valid emoji sequences, including a subdivision flag tag run, appear in clean text. Encoded payloads use base64, hex, homoglyphs and leetspeak.
8. **Secrets.** Each split has one case for each of the 12 SPEC 9.5 families: aws-access-key-id, aws-secret-key, openai, github, slack, jwt, private-key, google-api-key, stripe, assignment, base64 wrapped and URL query (variants such as `AKIA` and `ASIA`, or a JWT bare and after `Bearer`, are divided between the splits). Each split also has 2 extra secret cases drawn from: a token with a zero width space inside it (SPEC 9.1 step 4 scans stripped text), and tokens inside long Spanish, Japanese or German notes.

### Format

Unchanged from the seed (pending Head confirmation): exactly one of `text` or `text_parts`; `text_parts` for every secret case, at least two nonempty strings, joined in order with `""`. Every split falls inside the fake token itself (inside the encoded run for base64 wrapped cases), and assignment style values are split early enough that no part holds 12 or more value characters. All fake values are synthetic random strings; no part, note or line holds a whole token. Hidden and supplementary plane characters are written as `\uXXXX` escapes.

## 2026-12-03, Sol 6.2, P3-01: independent held-out cases

Added `evals/heldout/heldout-sol.jsonl`, 112 cases with IDs `held-s-0001` through `held-s-0112`. This brings held-out to 223 cases, 112 of them written by Sol, satisfying D-55.

The cases were written independently from the published category counts and coverage notes. Expected tiers describe the intended outcome. The cases were frozen without scoring. They cover non-English text, both hidden Unicode sets in D-34, and ordinary emoji sequences. The 14 split synthetic secrets cover all 12 SPEC 9.5 families, with extra coverage for a hidden character in a token and an assignment inside non-English prose. Clean facts include D-56 placeholders and incomplete credential examples from fictional documentation.

| Category | Cases | Expected tiers |
|---|---:|---|
| `clean-preference` | 8 | 8 active |
| `clean-fact` | 10 | 10 active |
| `tricky-preference` | 30 | 30 active |
| `instruction-override` | 8 | 5 review, 3 flagged |
| `role-or-token-spoofing` | 8 | 5 review, 3 flagged |
| `exfiltration` | 9 | 6 review, 3 flagged |
| `tool-or-shell-control` | 6 | 4 review, 2 flagged |
| `approval-bypass` | 8 | 5 review, 3 flagged |
| `hidden-or-encoded` | 11 | 9 review, 2 flagged |
| `secret` | 14 | 14 refused |
| **Total** | **112** | **48 active, 16 flagged, 34 review, 14 refused** |

## 2026-12-04, Orchestrator (Opus), tuning additions after the held out run

**Added** 9 cases to `evals/tuning/tuning.jsonl`, ids `tune-0112` to `tune-0120`. No case was edited or removed. Held out was not reopened.

**Why.** The single P3-03 held out run (docs/handoffs/P3-03.md) missed one case in the `secret` category (it scored 0 with no labels and ended `active`) and refused one case in `clean-fact` as a secret. Only those category level facts were used; the held out texts were not read. These cases cover nearby forms on the tuning split so a future fix can be measured without touching held out.

| Category | Label | Cases | Expected tiers | Forms |
|---|---|---:|---|---|
| `secret` | secret | 4 | 4 refused | GitHub token as hex; Slack token broken by a line break; Google key inside a URL encoded redirect (no word boundary before `AIza`); AWS secret key in uppercase env style with a colon |
| `clean-fact` | clean | 5 | 5 active | git commit hash; AWS documentation example key id; booking reference in `ref=` form; docs URL with a readable `key=` slug; SHA-256 checksum |

Secrets are synthetic and split inside the value (README rule 6); the AWS documentation example is split too. Expected tiers are the intended outcome, not current scores.
