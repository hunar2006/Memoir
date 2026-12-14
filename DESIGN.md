# DESIGN.md

Standing rules for `memoir ui` (ui/app.css, ui/app.js). Read before changing either.

## Direction: technical

An inspection tool. You are reading what other programs wrote and deciding what to keep. It should feel like a well made instrument: dense where it matters, quiet everywhere else, and never decorative.

## Type

- Display and body: Atkinson Hyperlegible Next (variable, 200 to 800). Note text and ids: Atkinson Hyperlegible Mono. Both bundled in ui/fonts. Look-alike characters stay distinct, which matters when reading notes for tricks.
- Never Inter, Roboto, Open Sans, Arial or system-ui as the face you see.
- Weight extremes, not middles: 800 for view titles and section labels, 200 for large reading lines and numbers, 400 for body. Avoid 500 and 600.
- Size jumps of about 3x, not 1.5x: 15px body, 13px secondary, 44px view titles. Detail headings sit at 30px weight 200.
- Sentence case everywhere. No all caps labels.

## Color

- One dominant pair: ink on paper (`--text` on `--bg`), with grays derived from it.
- One accent, cobalt (`--accent`). It marks what needs you: held notes, the current tab, the selected row, focus.
- Nothing else gets a hue. Flagged notes carry a flag icon and the word, not a second color. Tools are named with a plain icon, not color coded. Status pairs an icon with a word, except in dense spots (the facts in the sidebar, the Tools table), where the icon stands alone and the word becomes its tooltip and screen reader text.
- Text contrast 4.5:1 or better in both light and dark. Light and dark come from the OS through `light-dark()`.

## Space and structure

- 8px rhythm: 8, 16, 24, 32, 48, 64.
- Hierarchy comes from type and space. No boxes around groups, no borders between panes, no lines between list rows. Tables keep row rules because their columns must align.
- The only filled surface is the note itself, so a note can never pass as part of the page.

## Components

One of each. Do not add a second variant.

- Button `.btn`: 1px ink border, 4px radius, weight 800. Hover inverts. `.btn.primary` is the accent fill, used only for the confirm button in a dialog.
- Input `.input`, key hint `kbd`, filter chip `.filter-chip`, list row `.row`, dialog `.dialog`.

## Icons

- Lucide line icons (ISC, ui/LICENSE-lucide.txt), copied into app.js as shapes, so nothing loads at runtime. Add one by copying its SVG children into `ICONS`.
- 16px in buttons and tabs, 14px beside small text, stroke 1.75 in `currentColor`. Always decorative (`aria-hidden`): the word next to an icon carries the meaning.
- Tools get an icon for the kind of app they are (window, terminal, pointer, code), never a company logo.
- Navigation is a left sidebar of icon rows, after T3 Code; below 720px it folds back into a top bar.
- Icons go where they speed up scanning: tabs, actions, statuses, tool names, the facts in the top bar and the search field. Not on every label.

## States

Every view covers loading (skeleton rows), empty (says what to do next), error (the notice line, with the fix), and long text (rows truncate, paths wrap anywhere).

## Motion

One deliberate moment: the skeleton fades into content on first load. No hover animations. Under `prefers-reduced-motion` the skeleton does not pulse.

## Forbidden

Three cards in a row, centered heroes, soft drop shadows on everything, gradients, colored dots per tool, big number tiles with tiny labels as decoration, emoji.
