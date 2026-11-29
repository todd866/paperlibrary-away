import { describe, expect, it } from "vitest";

import {
  compareLocators,
  newerLocator,
  parseLocator,
  sameLocator,
  withPlausibleTime,
  type Locator,
} from "../lib/locator";

function locator(overrides: Partial<Locator> = {}): Locator {
  return {
    spine: 3,
    fraction: 0.5,
    cfi: "epubcfi(/6/8!/4/2/2)",
    ts: "2026-07-27T08:00:00.000Z",
    ...overrides,
  };
}

describe("locator validation", () => {
  it("accepts valid boundary values and strips unknown fields", () => {
    expect(parseLocator({
      spine: 0,
      fraction: 0,
      cfi: "",
      ts: "2026-07-27T08:00:00.000Z",
      secret: "do not retain",
    })).toEqual({
      spine: 0,
      fraction: 0,
      ts: "2026-07-27T08:00:00.000Z",
    });
    expect(parseLocator({
      spine: 1_000_000,
      fraction: 1,
      cfi: "epubcfi(/6/2)",
      ts: "2026-07-27T08:00:00.000Z",
    })).toEqual({
      spine: 1_000_000,
      fraction: 1,
      cfi: "epubcfi(/6/2)",
      ts: "2026-07-27T08:00:00.000Z",
    });
  });

  const invalidLocators: Array<[string, unknown]> = [
    ["null", null],
    ["an array", []],
    ["a fractional spine", locator({ spine: 1.5 })],
    ["a negative spine", locator({ spine: -1 })],
    ["an excessive spine", locator({ spine: 1_000_001 })],
    ["a negative fraction", locator({ fraction: -0.01 })],
    ["an excessive fraction", locator({ fraction: 1.01 })],
    ["a non-finite fraction", locator({ fraction: Number.NaN })],
    ["an invalid timestamp", locator({ ts: "not-a-date" })],
    ["a timestamp without a zone", locator({ ts: "2026-07-27T08:00:00.000" })],
    ["an excessive timestamp", locator({ ts: `${"2".repeat(65)}Z` })],
    ["a non-string CFI", { ...locator(), cfi: 42 }],
    ["an excessive CFI", locator({ cfi: "x".repeat(16_385) })],
  ];

  it.each(invalidLocators)("rejects %s", (_label: string, candidate: unknown) => {
    expect(parseLocator(candidate)).toBeNull();
  });
});

describe("locator ordering", () => {
  it("orders different timestamps chronologically", () => {
    const older = locator({ ts: "2026-07-27T07:59:59.999Z" });
    const newer = locator({ ts: "2026-07-27T08:00:00.000Z" });

    expect(compareLocators(older, newer)).toBeLessThan(0);
    expect(compareLocators(newer, older)).toBeGreaterThan(0);
    expect(newerLocator(older, newer)).toBe(newer);
    expect(newerLocator(newer, older)).toBe(newer);
  });

  it("uses a stable tie-break for same-millisecond writes", () => {
    const left = locator({ spine: 1, fraction: 0.25, cfi: "epubcfi(/6/2)" });
    const right = locator({ spine: 2, fraction: 0.25, cfi: "epubcfi(/6/2)" });

    expect(compareLocators(left, right)).toBeLessThan(0);
    expect(compareLocators(right, left)).toBeGreaterThan(0);
    expect(newerLocator(left, right)).toBe(right);
  });

  it("compares spine indices numerically when timestamps tie", () => {
    const ts = "2026-07-27T08:00:00.000Z";
    const spineNine = locator({ spine: 9, ts });
    const spineTen = locator({ spine: 10, ts });

    expect(compareLocators(spineNine, spineTen)).toBeLessThan(0);
    expect(compareLocators(spineTen, spineNine)).toBeGreaterThan(0);
    expect(newerLocator(spineNine, spineTen)).toBe(spineTen);
  });

  it("compares fractions numerically when spine and timestamp tie", () => {
    const ts = "2026-07-27T08:00:00.000Z";
    const earlier = locator({ spine: 4, fraction: 0.2, ts });
    const later = locator({ spine: 4, fraction: 0.8, ts });

    expect(compareLocators(earlier, later)).toBeLessThan(0);
    expect(compareLocators(later, earlier)).toBeGreaterThan(0);
    expect(newerLocator(earlier, later)).toBe(later);
  });

  it("compares CFI lexicographically when spine, fraction, and timestamp tie", () => {
    const ts = "2026-07-27T08:00:00.000Z";
    const left = locator({ spine: 5, fraction: 0.5, cfi: "epubcfi(/6/2)", ts });
    const right = locator({ spine: 5, fraction: 0.5, cfi: "epubcfi(/6/8)", ts });

    expect(compareLocators(left, right)).toBeLessThan(0);
    expect(compareLocators(right, left)).toBeGreaterThan(0);
    expect(newerLocator(left, right)).toBe(right);
  });

  it("distinguishes exact equality from positions that merely share a timestamp", () => {
    const original = locator();
    const copy = { ...original };
    const moved = locator({ fraction: 0.75 });

    expect(compareLocators(original, copy)).toBe(0);
    expect(sameLocator(original, copy)).toBe(true);
    expect(sameLocator(original, moved)).toBe(false);
    expect(newerLocator(undefined, original)).toBe(original);
    expect(newerLocator(original, undefined)).toBe(original);
  });
});

  it("breaks ties between ISO spellings of the same instant, so compare-equal implies same", () => {
    const bare = locator({ spine: 5, fraction: 0.5, ts: "2026-07-27T08:00:00Z" });
    const withMs = locator({ spine: 5, fraction: 0.5, ts: "2026-07-27T08:00:00.000Z" });

    expect(compareLocators(bare, withMs)).not.toBe(0);
    expect(compareLocators(bare, withMs)).toBe(-compareLocators(withMs, bare));
  });

describe("withPlausibleTime", () => {
  const now = Date.parse("2026-10-29T10:00:00.000Z");
  it("keeps the place but not a timestamp from a clock running far ahead", () => {
    const fixed = withPlausibleTime({ spine: 4, fraction: 0.5, ts: "2027-10-29T10:00:00.000Z" }, now);
    expect(fixed).toEqual({ spine: 4, fraction: 0.5, ts: "2026-10-29T10:00:00.000Z" });
  });
  it("leaves ordinary clock skew alone", () => {
    const skewed = { spine: 4, fraction: 0.5, ts: "2026-10-29T10:05:00.000Z" };
    expect(withPlausibleTime(skewed, now)).toBe(skewed);
  });
});
