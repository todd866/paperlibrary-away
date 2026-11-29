import { describe, expect, it } from "vitest";

import { SessionTracker } from "../lib/sessiontracker";

const START = Date.parse("2026-08-06T02:00:00.000Z");

function trackerAt(clock: { now: number }, spineCount = 40) {
  return new SessionTracker("s1", "Red Mars", spineCount, () => clock.now);
}

describe("SessionTracker", () => {
  it("records nothing until the reader moves", () => {
    const clock = { now: START };
    const tracker = trackerAt(clock);
    expect(tracker.hasEvents()).toBe(false);
    expect(tracker.sessions()).toEqual([]);
  });

  // Someone who went from chapter 3 to chapter 31 navigated there; counting it as reading is what
  // makes a lookup look like a sitting.
  it("treats a multi-chapter move as a jump and a page turn as an advance", () => {
    const clock = { now: START };
    const tracker = trackerAt(clock);
    tracker.record(3, 0.1);
    clock.now += 30_000;
    tracker.record(4, 0.12); // next chapter: a page turn
    clock.now += 30_000;
    tracker.record(31, 0.8); // a long way off: navigated

    const [session] = tracker.sessions();
    expect(session.advances).toBe(2);
    expect(session.jumps).toBe(1);
  });

  // A flush that never reaches the server must not have thrown the history away.
  it("does not discard events when the sittings are read", () => {
    const clock = { now: START };
    const tracker = trackerAt(clock);
    tracker.record(3, 0.1);
    clock.now += 60_000;
    tracker.record(4, 0.2);

    const first = tracker.sessions();
    const second = tracker.sessions();
    expect(second).toEqual(first);
    expect(tracker.hasEvents()).toBe(true);
  });

  // Re-sending must be safe, because merge on the server is keyed by session id.
  it("keeps the same id across repeated reads so a resend merges", () => {
    const clock = { now: START };
    const tracker = trackerAt(clock);
    tracker.record(3, 0.1);
    clock.now += 60_000;
    tracker.record(4, 0.2);

    expect(tracker.sessions()[0].sessionId).toBe(tracker.sessions()[0].sessionId);
    expect(tracker.sessions()[0].sessionId).toBe("s1");
  });

  it("ignores a nonsense position rather than recording it", () => {
    const clock = { now: START };
    const tracker = trackerAt(clock);
    tracker.record(Number.NaN, 0.5);
    tracker.record(-3, 0.5);
    expect(tracker.hasEvents()).toBe(false);
  });

  // An unknown book length must not be reported as a confident zero.
  it("marks the sitting partial when the spine count is unknown", () => {
    const clock = { now: START };
    const tracker = trackerAt(clock, 0);
    tracker.record(3, 0.1);
    clock.now += 30_000;
    tracker.record(4, 0.2);

    expect(tracker.sessions()[0].partial).toBe(true);
  });

  // Steady reading, each step inside the idle bound, so it stays one sitting.
  it("reports the ground covered across a sitting", () => {
    const clock = { now: START };
    const tracker = trackerAt(clock);
    tracker.record(3, 0.10);
    for (const [spine, fraction] of [[4, 0.14], [5, 0.18], [6, 0.21], [7, 0.24], [8, 0.26], [9, 0.28]] as const) {
      clock.now += 5 * 60_000; // under IDLE_GAP_SECONDS, so no split
      tracker.record(spine, fraction);
    }

    const sessions = tracker.sessions();
    expect(sessions).toHaveLength(1);
    const [session] = sessions;
    expect(session.startFraction).toBeCloseTo(0.10);
    expect(session.endFraction).toBeCloseTo(0.28);
    expect(session.startSpine).toBe(3);
    expect(session.endSpine).toBe(9);
  });
});
