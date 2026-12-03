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
