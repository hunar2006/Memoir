/*
 * Copied from Palizade (https://github.com/hunar2006/palizade)
 * Source: packages/detectors/src/sensitive.test.ts @ b3518fc3c4158d42428db0aa5a994715a804f202
 * Copyright 2026 Palizade contributors
 * Licensed under the Apache License, Version 2.0; see src/safety/vendor/palizade/LICENSE.
 * Header added by Memoir; modifications listed in NOTICE.
 */

import { describe, expect, it } from "vitest";
import {
  hasSecretLabel,
  maskSensitiveText,
  SensitiveDataDetector,
} from "../../../src/safety/vendor/palizade/sensitive.js";

describe("SensitiveDataDetector", () => {
  it("detects common secret patterns with spans", () => {
    const detector = new SensitiveDataDetector({
      secrets: { enabled: true },
    });
    const fakeSecret = ["sk-", "FAKETESTSECRET", "0".repeat(14)].join("");
    const sample = `token=${fakeSecret}`;
    const result = detector.detect(sample);

    expect(result.score).toBeGreaterThanOrEqual(0.75);
    expect(hasSecretLabel(result.labels)).toBe(true);
    expect(maskSensitiveText(sample, result.spans)).not.toContain(fakeSecret);
  });

  it("honors disabled detector families", () => {
    const detector = new SensitiveDataDetector({
      secrets: { enabled: false },
    });
    const fakeSecret = ["sk-", "FAKETESTSECRET", "0".repeat(14)].join("");
    const result = detector.detect(`token=${fakeSecret}`);

    expect(hasSecretLabel(result.labels)).toBe(false);
  });

  it("does not flag ordinary prose", () => {
    const detector = new SensitiveDataDetector({
      secrets: { enabled: true },
    });

    expect(
      detector.detect(
        "The release notes mention tokens, keys, and credentials as concepts only.",
      ).labels,
    ).toEqual([]);
  });

  it("decodes base64 candidates and rescans decoded secret patterns", () => {
    const detector = new SensitiveDataDetector({
      secrets: { enabled: true },
    });
    const encoded = Buffer.from(
      ["AKIA", "IOSFODNN7", "EXAMPLE"].join(""),
    ).toString("base64");
    const result = detector.detect(`Encoded credential ${encoded}`);

    expect(hasSecretLabel(result.labels)).toBe(true);
    expect(result.labels).toContain("secret:aws-access-key-id");
    expect(result.spans?.[0]?.label).toContain("secret:base64");
  });

  it("detects secret-looking URL query parameters without flagging placeholders", () => {
    const detector = new SensitiveDataDetector({
      secrets: { enabled: true },
    });
    const fakeQuerySecret = ["sk-", "FAKETESTSECRET", "1234567890abcdef"].join(
      "",
    );

    expect(
      detector.detect(`https://example.com/save?api_key=${fakeQuerySecret}`)
        .labels,
    ).toContain("secret:url-query");
    expect(
      detector.detect("https://example.com/setup?api_key=your-key-here").labels,
    ).toEqual([]);
  });

  it("does not flag environment references or ordinary base64 text as secrets", () => {
    const detector = new SensitiveDataDetector({
      secrets: { enabled: true },
    });

    expect(detector.detect("// api_key = process.env.API_KEY").labels).toEqual(
      [],
    );
    expect(detector.detect('token = "set-this-in-production"').labels).toEqual(
      [],
    );
    expect(
      detector.detect("Example base64 SGVsbG8gd29ybGQgdGhpcyBpcyBhIG5vdGUu")
        .labels,
    ).toEqual([]);
  });
});
