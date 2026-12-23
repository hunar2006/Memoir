/**
 * U+200C and U+200D change how a word is written in Persian, Hindi, Punjabi, Bengali and
 * related scripts, so one between two of their letters (or a U+200D after a virama) is
 * text, not a hidden character. Anywhere else, or doubled, it stays hidden.
 */
const LETTER = String.raw`[[\p{scx=Arab}\p{scx=Deva}\p{scx=Beng}\p{scx=Guru}\p{scx=Gujr}\p{scx=Orya}\p{scx=Taml}\p{scx=Telu}\p{scx=Knda}\p{scx=Mlym}\p{scx=Sinh}]&&[\p{L}\p{M}]]`;
const VIRAMA = String.raw`[\u094D\u09CD\u0A4D\u0ACD\u0B4D\u0BCD\u0C4D\u0CCD\u0D4D\u0DCA]`;
export const WORD_JOINER = String.raw`(?<=${LETTER})[\u200C\u200D](?=${LETTER})|(?<=${VIRAMA})\u200D(?![\u200C\u200D])`;
const WORD_JOINERS = new RegExp(WORD_JOINER, "gv");

/** Offsets of the joiners in `text` that belong to a word. */
export function wordJoiners(text: string): ReadonlySet<number> {
  return new Set([...text.matchAll(WORD_JOINERS)].map((m) => m.index));
}
