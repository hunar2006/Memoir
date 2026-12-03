/*
 * Copied from Palizade (https://github.com/hunar2006/palizade)
 * Source: packages/detectors/src/metadata.ts @ b3518fc3c4158d42428db0aa5a994715a804f202
 * Copyright 2026 Palizade contributors
 * Licensed under the Apache License, Version 2.0; see src/safety/vendor/palizade/LICENSE.
 * Header added by Memoir; modifications listed in NOTICE.
 */

export interface HiddenUnicodeFinding {
  count: number;
  codePoints: string[];
}

const MAX_REPORTED_CODE_POINTS = 32;

const TAG_START = 0xe0000;
const TAG_END = 0xe007f;
const BLACK_FLAG = 0x1f3f4;
const CANCEL_TAG = 0xe007f;

// Every code point Unicode says renders as nothing (4,000+, including fillers and bidi controls).
const DEFAULT_IGNORABLE = /^\p{Default_Ignorable_Code_Point}$/u;

export function isHiddenCodePoint(cp: number): boolean {
  return (
    (cp >= TAG_START && cp <= TAG_END) ||
    cp === 0x2800 ||
    DEFAULT_IGNORABLE.test(String.fromCodePoint(cp))
  );
}

/**
 * Returns the indexes (in code points) of hidden characters that are not part of a valid emoji
 * sequence: TAG runs inside a subdivision flag and variation selectors after a pictograph are kept.
 */
function hiddenIndexes(cps: number[]): number[] {
  const hidden: number[] = [];
  for (let index = 0; index < cps.length; index += 1) {
    const cp = cps[index]!;
    if (cp === BLACK_FLAG) {
      let end = index + 1;
      while (
        end < cps.length &&
        cps[end]! >= TAG_START &&
        cps[end]! < CANCEL_TAG
      )
        end += 1;
      if (end > index + 1 && cps[end] === CANCEL_TAG) {
        index = end;
        continue;
      }
    }
    if (!isHiddenCodePoint(cp)) continue;
    const previous = index > 0 ? cps[index - 1]! : undefined;
    if (
      (cp === 0xfe0f || cp === 0xfe0e) &&
      previous !== undefined &&
      isEmojiBase(previous)
    )
      continue;
    if (
      cp === 0x200d &&
      previous !== undefined &&
      isEmojiBase(previous) &&
      index + 1 < cps.length &&
      isEmojiBase(cps[index + 1]!)
    )
      continue;
    hidden.push(index);
  }
  return hidden;
}

function isEmojiBase(cp: number): boolean {
  const char = String.fromCodePoint(cp);
  return (
    /\p{Extended_Pictographic}|\p{Emoji_Modifier}|[0-9#*]/u.test(char) ||
    cp === 0xfe0f
  );
}

export function findHiddenUnicode(text: string): HiddenUnicodeFinding {
  const cps = [...text].map((char) => char.codePointAt(0)!);
  const indexes = hiddenIndexes(cps);
  const codePoints = [
    ...new Set(indexes.map((index) => formatCodePoint(cps[index]!))),
  ].slice(0, MAX_REPORTED_CODE_POINTS);
  return { count: indexes.length, codePoints };
}

export function stripHiddenUnicode(text: string): string {
  const chars = [...text];
  const cps = chars.map((char) => char.codePointAt(0)!);
  const drop = new Set(hiddenIndexes(cps));
  if (drop.size === 0) return text;
  return chars.filter((_, index) => !drop.has(index)).join("");
}

export function formatCodePoint(cp: number): string {
  return `U+${cp.toString(16).toUpperCase().padStart(4, "0")}`;
}

/** Escapes every non printing character as \u{XXXX} so payloads can never be displayed invisibly. */
export function escapeNonPrinting(text: string): string {
  let output = "";
  for (const char of text) {
    const cp = char.codePointAt(0)!;
    if (char === "\\") {
      output += "\\\\";
    } else if (char === "\n") {
      output += "\\n";
    } else if (char === "\r") {
      output += "\\r";
    } else if (char === "\t") {
      output += "\\t";
    } else if (
      isHiddenCodePoint(cp) ||
      /[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Zl}\p{Zp}]/u.test(char) ||
      (/\p{Zs}/u.test(char) && char !== " ")
    ) {
      output += `\\u{${cp.toString(16).toUpperCase()}}`;
    } else {
      output += char;
    }
  }
  return output;
}
