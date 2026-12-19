# DESIGN.md

Standing rules for `memoir ui`: the plain page (ui/app.css, ui/app.js) and the React side (ask/). Read before changing either.

## Direction

An inspection tool, after T3 Code. You are reading what other programs wrote and deciding what to keep. Calm, roomy and easy to scan; dark mode first, light mode equal.

## Words

Use one word per thing, everywhere in the UI and docs.

| Use | Instead of |
| --- | --- |
| Note | Memory, save |
| Rule | Instruction |
| Suggested rule | Tool suggestion, "not a rule yet" |
| App | Tool |
| Saved by | Writer, Who |
| You | user |

Show app names, never ids (`cursor` is Grok Build). Ids may appear in tooltips and in monospace where the id itself is the point.

## Type

- Atkinson Hyperlegible Next for everything you read, notes included. Atkinson Hyperlegible Mono only for ids, file paths, commands and code. Both are bundled in ui/fonts.
- Never Inter, Roboto, Open Sans, Arial or system-ui as the face you see.
- Two weights: 400 for body, 650 for headings, titles, labels and numbers.
- Sizes: 15px body, 13px secondary, 30px page titles, 15px section titles.
- Sentence case everywhere. No all caps labels.

## Color

- Ink on paper (`--text` on `--bg`), with grays derived from it. Light and dark come from the OS through `light-dark()`.
- One accent, cobalt (`--accent`). It marks what needs you: waiting items, the current tab, the selected row, focus.
- Nothing else gets a hue. Flagged notes carry a flag icon and the word, not a second color.
- Text contrast 4.5:1 or better in both themes.

## Space and structure

- 8px rhythm: 8, 16, 24, 32, 48, 64.
- Sections are separated by space and a thin rule (`--line`), not by boxes.
- Notes are rounded filled boxes (`--sunken`, 10px radius). A note never reads as part of the page.
- Flagged notes: show the reason first as the title, then app, project and date, then the note text in its filled box. Note text is never the boldest thing on the card.
- Tables keep row rules because their columns must align.

## Navigation

Five tabs in a left sidebar, plus Settings at the bottom:

1. Home: the question box and home cards.
2. Review: everything waiting for you (new apps, flagged notes and rules, suggested rules), then Housekeeping (duplicates, old handoffs, quality findings) with its own count. The badge counts only what is waiting (D-127).
3. Notes: all notes, as a list or by date.
4. Projects: projects and their rules.
5. Apps: connected apps and what they can access.

Settings holds the answer model, history and the skipped files scan. Below 720px the sidebar becomes a bottom bar with the label under the icon. The current tab lives in the address (`#notes`), so reload and Back work.

## Components

One of each. Do not add a second variant.

- Button `.btn`: 1px border, rounded, weight 650. `.btn.primary` is the accent fill, used for the main action of a dialog or card.
- Input `.input`, key hint `kbd` (hidden on touch widths), filter chip `.filter-chip`, list row `.row`, dialog `.dialog`.

## Icons

- Lucide line icons (ISC, ui/LICENSE-lucide.txt), copied in as shapes, so nothing loads at runtime.
- 16px in buttons and tabs, 14px beside small text, stroke 1.75 in `currentColor`, `aria-hidden`: the word next to an icon carries the meaning.
- Apps show their own logo (ui/apps/*.png, shipped in 0.4.1) next to the app name. Black logos invert in dark mode.

## States

Every view covers loading (skeleton rows), empty (says what to do next), error (the notice line, with the fix), and long text (titles may run to two lines, paths wrap anywhere).

## Motion

One deliberate moment: the skeleton fades into content on first load. No hover animations. Under `prefers-reduced-motion` the skeleton does not pulse.

## Forbidden

Centered heroes, soft drop shadows on everything, gradients, colored dots per app, big number tiles as decoration, emoji.
