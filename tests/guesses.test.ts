import { describe, expect, it } from "vitest";
import { GUESS_LIMIT, GUESS_WINDOW_MS, guessAllowed, recentFailures } from "../lib/guesses";

const now = Date.parse("2026-10-29T12:00:00.000Z");
const hour = 60 * 60 * 1000;

describe("passphrase guess limit", () => {
  it("allows the fiftieth wrong guess and refuses the fifty-first attempt", () => {
    const fortyNine = Array.from({ length: GUESS_LIMIT - 1 }, (_, i) => now - i * 1000);
    expect(guessAllowed(recentFailures(fortyNine, now), now).allowed).toBe(true);
    const fifty = Array.from({ length: GUESS_LIMIT }, (_, i) => now - i * 1000);
    expect(guessAllowed(recentFailures(fifty, now), now).allowed).toBe(false);
  });

  it("reopens when the oldest guesses are a day old", () => {
    const fifty = Array.from({ length: GUESS_LIMIT }, (_, i) => now - 20 * hour + i * 1000);
    const { allowed, retryAt } = guessAllowed(recentFailures(fifty, now), now);
    expect(allowed).toBe(false);
    expect(retryAt).toBe(now - 20 * hour + GUESS_WINDOW_MS);
    const later = retryAt! + 1;
    expect(guessAllowed(recentFailures(fifty, later), later).allowed).toBe(true);
  });

  it("ignores guesses older than a day and junk in the stored log", () => {
    expect(recentFailures([now - 25 * hour, "x", null, now - hour, now + hour], now)).toEqual([now - hour]);
    expect(recentFailures({ not: "a list" }, now)).toEqual([]);
  });
});
