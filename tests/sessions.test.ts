import { describe, expect, it } from "vitest";

import {
  IDLE_GAP_SECONDS,
  bookFraction,
  bookKeyFor,
  mergeSessions,
  parseSession,
  sessionsFromEvents,
  type ReadingSession,
  type SessionEvent,
} from "../lib/sessions";

const START = Date.parse("2026-08-06T02:00:00.000Z");

function event(offsetSeconds: number, overrides: Partial<SessionEvent> = {}): SessionEvent {
  return {
    at: START + offsetSeconds * 1000,
    spine: 10,
    fraction: 0.4,
    kind: "advance",
    ...overrides,
  };
}

function session(overrides: Partial<ReadingSession> = {}): ReadingSession {
  return {
    schema: "paperlibrary.reading_session.v1",
    sessionId: "s1",
    bookKey: "redmars",
    device: "away",
    startedAt: "2026-08-06T02:00:00.000Z",
    endedAt: "2026-08-06T02:30:00.000Z",
    startSpine: 3,
    endSpine: 6,
    spineCount: 40,
    startFraction: 0.1,
    endFraction: 0.2,
    activeSeconds: 1800,
    advances: 90,
    jumps: 1,
    partial: false,
    ...overrides,
  };
}

describe("sessionsFromEvents", () => {
  it("reports a single sitting with its span and effort", () => {
    const result = sessionsFromEvents("s1", "redmars", 40, [
      event(0, { spine: 3, fraction: 0.1 }),
      event(60, { spine: 4, fraction: 0.12 }),
      event(120, { spine: 5, fraction: 0.15, kind: "jump" }),
    ]);

    expect(result).toHaveLength(1);
    expect(result[0].startSpine).toBe(3);
    expect(result[0].endSpine).toBe(5);
    expect(result[0].activeSeconds).toBe(120);
    expect(result[0].advances).toBe(2);
    expect(result[0].jumps).toBe(1);
  });

  // A phone put down mid-flight and picked up two hours later had two sittings. Reporting one
  // claims reading that did not happen.
  it("splits on a long idle gap", () => {
    const result = sessionsFromEvents("s1", "redmars", 40, [
      event(0, { spine: 3 }),
      event(60, { spine: 4 }),
      event(60 + IDLE_GAP_SECONDS + 30, { spine: 5 }),
      event(60 + IDLE_GAP_SECONDS + 90, { spine: 6 }),
    ]);

    expect(result).toHaveLength(2);
    expect(result[0].endSpine).toBe(4);
    expect(result[1].startSpine).toBe(5);
  });

  // Two sittings sharing an id would collapse into one in the merged view.
  it("gives split sittings distinct but derived ids", () => {
    const result = sessionsFromEvents("s1", "redmars", 40, [
      event(0),
      event(IDLE_GAP_SECONDS + 30),
    ]);

    expect(result.map((s) => s.sessionId)).toEqual(["s1", "s1-1"]);
    // Deterministic: re-deriving the same events must not mint new history.
    const again = sessionsFromEvents("s1", "redmars", 40, [
      event(0),
      event(IDLE_GAP_SECONDS + 30),
    ]);
    expect(again.map((s) => s.sessionId)).toEqual(result.map((s) => s.sessionId));
  });

  // A book left open on a seat-back table is not a nine-hour read.
  it("caps each gap so idle time is not counted as reading", () => {
    const result = sessionsFromEvents("s1", "redmars", 40, [
      event(0),
      event(IDLE_GAP_SECONDS - 1),
    ]);

    expect(result).toHaveLength(1);
    expect(result[0].activeSeconds).toBeLessThanOrEqual(IDLE_GAP_SECONDS);
  });

  it("marks a record partial when the book length is unknown", () => {
    const result = sessionsFromEvents("s1", "redmars", 0, [event(0), event(30)]);
    expect(result[0].partial).toBe(true);
  });

  it("records nothing for a book that was never moved through", () => {
    expect(sessionsFromEvents("s1", "redmars", 40, [])).toEqual([]);
  });
});

describe("parseSession", () => {
  it("accepts a well-formed record", () => {
    expect(parseSession(session())?.sessionId).toBe("s1");
  });

  // These records cross a network boundary and are rendered on another machine.
  it("refuses anything that is not a session", () => {
    expect(parseSession(null)).toBeNull();
    expect(parseSession("s1")).toBeNull();
    expect(parseSession(session({ sessionId: "" }))).toBeNull();
    expect(parseSession(session({ sessionId: "../../etc/passwd" }))).toBeNull();
    expect(parseSession(session({ device: "desktop" as never }))).toBeNull();
    expect(parseSession(session({ endedAt: "2026-08-06T01:00:00.000Z" }))).toBeNull(); // ends first
    expect(parseSession(session({ startedAt: "not a date" }))).toBeNull();
  });

  // A record claiming more reading than the clock allows is a bug or a forgery, and either way
  // must not inflate a reading total on the desktop.
  it("never lets active time exceed the elapsed span", () => {
    const parsed = parseSession(session({ activeSeconds: 999_999 }));
    expect(parsed?.activeSeconds).toBeLessThanOrEqual(1801);
  });

  it("normalises the book key so it matches the desktop's", () => {
    expect(parseSession(session({ bookKey: "Red Mars!" }))?.bookKey).toBe("redmars");
    expect(bookKeyFor("A Game of Thrones")).toBe("agameofthrones");
  });

  it("keeps an unknown fraction negative rather than calling it zero", () => {
    expect(parseSession(session({ startFraction: -1 }))?.startFraction).toBe(-1);
    expect(parseSession(session({ endFraction: 5 }))?.endFraction).toBe(1);
  });
});

describe("mergeSessions", () => {
  // The phone flushes its outbox on landing and may resend what it already sent.
  it("is idempotent for a repeated send", () => {
    const first = mergeSessions([], [session()]);
    const second = mergeSessions(first.sessions, [session()]);

    expect(second.sessions).toHaveLength(1);
    expect(second.accepted).toBe(0);
    expect(second.stale).toBe(1);
  });

  // The reader kept reading after the first flush; the longer record must win.
  it("replaces a stored session that has since grown", () => {
    const stored = mergeSessions([], [session()]).sessions;
    const grown = session({ endedAt: "2026-08-06T03:00:00.000Z", activeSeconds: 3600 });

    const result = mergeSessions(stored, [grown]);

    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0].activeSeconds).toBe(3600);
    expect(result.accepted).toBe(1);
  });

  it("does not let a stale resend shrink what is stored", () => {
    const stored = mergeSessions([], [session({ endedAt: "2026-08-06T03:00:00.000Z" })]).sessions;
    const result = mergeSessions(stored, [session({ endedAt: "2026-08-06T02:30:00.000Z" })]);

    expect(result.sessions[0].endedAt).toBe("2026-08-06T03:00:00.000Z");
    expect(result.stale).toBe(1);
  });

  it("keeps distinct sittings apart and in time order", () => {
    const result = mergeSessions(
      [],
      [
        session({ sessionId: "later", startedAt: "2026-08-06T05:00:00.000Z", endedAt: "2026-08-06T05:30:00.000Z" }),
        session({ sessionId: "earlier", startedAt: "2026-08-06T01:00:00.000Z", endedAt: "2026-08-06T01:30:00.000Z" }),
      ],
    );

    expect(result.sessions.map((s) => s.sessionId)).toEqual(["earlier", "later"]);
  });
});

describe("bookFraction", () => {
  it("weights each spine document by its size", () => {
    // A two-paragraph map page must not count as much as a long chapter.
    expect(bookFraction([100, 900], 1, 0)).toBeCloseTo(0.1);
    expect(bookFraction([100, 900], 1, 0.5)).toBeCloseTo(0.55);
    expect(bookFraction([100, 900], 1, 1)).toBeCloseTo(1);
  });
  it("is unknown without weights or out of range", () => {
    expect(bookFraction([], 0, 0.5)).toBe(-1);
    expect(bookFraction([10], 3, 0.5)).toBe(-1);
  });
  it("gives an empty document a place", () => {
    expect(bookFraction([0, 0], 1, 0)).toBeCloseTo(0.5);
  });
});
