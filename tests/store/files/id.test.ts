import { describe, expect, it } from "vitest";
import {
  MAX_ULID_TIME,
  ULID_LENGTH,
  generateId,
  isValidId,
  validateId,
} from "../../../src/store/id.js";
import {
  MEMORY_REJECTION_CODES,
  MemoryFormatError,
} from "../../../src/store/types.js";

describe("ULID generation and validation", () => {
  it("generates 26-character Crockford base32 ids without I, L, O, or U", () => {
    for (let i = 0; i < 100; i += 1) {
      const id = generateId();
      expect(id).toHaveLength(ULID_LENGTH);
      expect(id).toMatch(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
      expect(id).not.toMatch(/[ILOU]/);
      expect(isValidId(id)).toBe(true);
    }
  });

  it("sorts ids made in a later millisecond after ids made earlier", () => {
    const earlier = generateId(1_700_000_000_000);
    const later = generateId(1_700_000_000_001);
    const muchLater = generateId(1_700_000_100_000);

    expect(earlier < later).toBe(true);
    expect(later < muchLater).toBe(true);
    expect([muchLater, earlier, later].sort()).toEqual([
      earlier,
      later,
      muchLater,
    ]);
  });

  it("encodes 48-bit timestamp boundaries and rejects invalid timestamps", () => {
    const zero = generateId(0);
    const max = generateId(MAX_ULID_TIME);

    expect(zero.slice(0, 10)).toBe("0000000000");
    expect(max.slice(0, 10)).toBe("7ZZZZZZZZZ");
    expect(zero < max).toBe(true);

    for (const invalidTimestamp of [-1, MAX_ULID_TIME + 1, 1.5, Number.NaN]) {
      let thrown: unknown;
      try {
        generateId(invalidTimestamp);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(MemoryFormatError);
      const err = thrown as MemoryFormatError;
      expect(err.code).toBe(MEMORY_REJECTION_CODES.INVALID_ID);
      expect(err.field).toBe("id");
      expect(err.rejection).toMatchObject({
        code: MEMORY_REJECTION_CODES.INVALID_ID,
        field: "id",
      });
    }
  });

  it("generates distinct random suffixes within the same millisecond", () => {
    const fixedTime = 1_764_742_857_000;
    const ids = new Set<string>();
    for (let i = 0; i < 50; i += 1) {
      ids.add(generateId(fixedTime));
    }
    expect(ids.size).toBe(50);
  });

  it("validates ULIDs and reports reasons for invalid values", () => {
    expect(validateId("01JF8ZQ3M4N5P6R7S8T9V0W1X2")).toBeNull();
    expect(validateId("01234567890123456789012345")).toBeNull();

    for (const invalid of [
      "",
      "01JF8ZQ3M4N5P6R7S8T9V0W1X",
      "01JF8ZQ3M4N5P6R7S8T9V0W1X23",
      "01jf8zq3m4n5p6r7s8t9v0w1x2",
      "01JF8ZQ3M4N5P6R7S8T9V0W1XI",
      "01JF8ZQ3M4N5P6R7S8T9V0W1XL",
      "01JF8ZQ3M4N5P6R7S8T9V0W1XO",
      "01JF8ZQ3M4N5P6R7S8T9V0W1XU",
      "81JF8ZQ3M4N5P6R7S8T9V0W1X2",
    ]) {
      expect(isValidId(invalid)).toBe(false);
      const rejection = validateId(invalid);
      expect(rejection).toMatchObject({
        code: MEMORY_REJECTION_CODES.INVALID_ID,
        field: "id",
      });
      expect(rejection?.message).toBeTypeOf("string");
      if (invalid.length > 0) {
        expect(JSON.stringify(rejection)).not.toContain(invalid);
      }
    }

    expect(validateId(123)).toMatchObject({
      code: MEMORY_REJECTION_CODES.INVALID_ID,
      field: "id",
    });
    expect(validateId(null)).toMatchObject({
      code: MEMORY_REJECTION_CODES.INVALID_ID,
      field: "id",
    });
  });
});
