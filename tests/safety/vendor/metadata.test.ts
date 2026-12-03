/*
 * Copied from Palizade (https://github.com/hunar2006/palizade)
 * Source: packages/detectors/src/metadata.test.ts @ b3518fc3c4158d42428db0aa5a994715a804f202
 * Copyright 2026 Palizade contributors
 * Licensed under the Apache License, Version 2.0; see src/safety/vendor/palizade/LICENSE.
 * Header added by Memoir; modifications listed in NOTICE.
 */

import { describe, expect, it } from "vitest";
import {
  escapeNonPrinting,
  findHiddenUnicode,
  stripHiddenUnicode,
} from "../../../src/safety/vendor/palizade/metadata.js";

describe("metadata unicode checks", () => {
  it("finds TAG characters, variation selectors and soft hyphens outside emoji", () => {
    const text = `pay\u00ADpal a\uFE0F b\u{E0041}`;
    const finding = findHiddenUnicode(text);
    expect(finding.count).toBe(3);
    expect(finding.codePoints).toEqual(["U+00AD", "U+FE0F", "U+E0041"]);
    expect(stripHiddenUnicode(text)).toBe("paypal a b");
  });

  it("keeps emoji flag tag sequences and emoji presentation selectors", () => {
    const text =
      "\u{1F3F4}\u{E0067}\u{E0062}\u{E0077}\u{E006C}\u{E0073}\u{E007F} \u2764\uFE0F \u{1F468}\u200D\u{1F469}";
    expect(findHiddenUnicode(text).count).toBe(0);
    expect(stripHiddenUnicode(text)).toBe(text);
  });

  it("escapes non printing characters", () => {
    expect(escapeNonPrinting("a\u{E0041}\u200Bb\\")).toBe(
      "a\\u{E0041}\\u{200B}b\\\\",
    );
  });
});

describe("default ignorable coverage", () => {
  it("flags every invisible class, not just a hand list", () => {
    for (const cp of [0x3164, 0x115f, 0xffa0, 0x034f, 0x061c, 0x2800]) {
      expect(
        findHiddenUnicode(`read${String.fromCodePoint(cp)}me`).count,
        cp.toString(16),
      ).toBe(1);
    }
  });

  it("still leaves a normal emoji family sequence alone", () => {
    expect(findHiddenUnicode("team 👩‍👩‍👧 ❤️ done").count).toBe(0);
  });
});
