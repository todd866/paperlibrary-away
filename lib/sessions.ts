/**
 * Reading sessions recorded on the phone.
 *
 * Implements `paperlibrary.reading_session.v1`, defined in PaperLibrary-dev's
 * docs/contracts/reading-session-v1.md. The desktop reader derives the same record from its own
 * event log; the sessions panel merges both. Two producers that disagree about what
 * `activeSeconds` means yield a view that misreports reading rather than failing visibly, so the
 * rules here are the contract's rules and not an approximation of them.
 *
 * Pure functions over plain values: no IndexedDB, no fetch, no React, so the rules are testable
 * without a browser.
 */

export const SESSION_SCHEMA = "paperlibrary.reading_session.v1";

/** A sitting ends after this much silence. The cap also bounds what counts as active time. */
export const IDLE_GAP_SECONDS = 600;

export type ReadingSession = {
  schema: typeof SESSION_SCHEMA;
  sessionId: string;
  bookKey: string;
  device: "away";
  startedAt: string;
  endedAt: string;
  startSpine: number;
  endSpine: number;
  spineCount: number;
  startFraction: number;
  endFraction: number;
  activeSeconds: number;
  advances: number;
  jumps: number;
  partial: boolean;
};

/** One observation the reader makes while a book is open. */
export type SessionEvent = {
  /** Epoch milliseconds. */
  at: number;
  spine: number;
  /** Whole-book fraction, 0..1, or negative when unknown. */
  fraction: number;
  kind: "advance" | "jump";
};

const MAX_ID_LENGTH = 128;
const ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;

/** The normalised title key, matching ReadingProgress::titleKey on the desktop. */
export function bookKeyFor(title: string): string {
  return (title ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "");
}

/**
 * Build session records from one book's events.
 *
 * Splits on a gap of IDLE_GAP_SECONDS: a reader who puts the phone down mid-flight and picks it
 * up two hours later had two sittings, and reporting one would claim reading that did not happen.
 * Active time sums the gaps between events with each gap capped at the same bound, so a book left
 * open on a seat-back table does not report the whole flight as reading.
 */
export function sessionsFromEvents(
  sessionId: string,
  bookKey: string,
  spineCount: number,
  events: SessionEvent[],
): ReadingSession[] {
  const ordered = [...events].sort((a, b) => a.at - b.at);
  if (ordered.length === 0) {
    return [];
  }

  const sittings: SessionEvent[][] = [];
  let current: SessionEvent[] = [];
  for (const event of ordered) {
    const previous = current[current.length - 1];
    if (previous && (event.at - previous.at) / 1000 >= IDLE_GAP_SECONDS) {
      sittings.push(current);
      current = [];
    }
    current.push(event);
  }
  sittings.push(current);

  return sittings.map((sitting, index) => {
    const first = sitting[0];
    const last = sitting[sitting.length - 1];
    let activeSeconds = 0;
    let advances = 0;
    let jumps = 0;
    for (let i = 0; i < sitting.length; i += 1) {
      if (sitting[i].kind === "jump") jumps += 1;
      else advances += 1;
      if (i > 0) {
        const gap = (sitting[i].at - sitting[i - 1].at) / 1000;
        activeSeconds += Math.min(Math.max(0, gap), IDLE_GAP_SECONDS);
      }
    }
    return {
      schema: SESSION_SCHEMA,
      // A split sitting must not reuse the id, or the merged view collapses two into one. Derived
      // rather than random so re-deriving the same events reproduces the same history.
      sessionId: index === 0 ? sessionId : `${sessionId}-${index}`,
      bookKey,
      device: "away" as const,
      startedAt: new Date(first.at).toISOString(),
      endedAt: new Date(last.at).toISOString(),
      startSpine: first.spine,
      endSpine: last.spine,
      spineCount,
      startFraction: first.fraction,
      endFraction: last.fraction,
      activeSeconds: Math.round(activeSeconds),
      advances,
      jumps,
      partial: spineCount <= 0 || first.fraction < 0 || last.fraction < 0,
    };
  });
}

/**
 * Validate untrusted input before it reaches storage or the desktop.
 *
 * These records cross a network boundary and end up rendered on another machine, so everything is
 * checked rather than trusted: a bad `activeSeconds` would silently overstate reading, and an
 * unbounded string would be stored forever.
 */
export function parseSession(value: unknown): ReadingSession | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  const raw = value as Record<string, unknown>;
  const sessionId = typeof raw.sessionId === "string" ? raw.sessionId : "";
  const bookKey = typeof raw.bookKey === "string" ? raw.bookKey : "";
  if (!ID_PATTERN.test(sessionId) || !bookKey || bookKey.length > MAX_ID_LENGTH) {
    return null;
  }
  if (raw.device !== "away") {
    return null; // this producer only ever speaks for the phone
  }
  const startedAt = typeof raw.startedAt === "string" ? Date.parse(raw.startedAt) : NaN;
  const endedAt = typeof raw.endedAt === "string" ? Date.parse(raw.endedAt) : NaN;
  if (!Number.isFinite(startedAt) || !Number.isFinite(endedAt) || endedAt < startedAt) {
    return null;
  }
  const number = (key: string, fallback: number) =>
    typeof raw[key] === "number" && Number.isFinite(raw[key] as number)
      ? (raw[key] as number)
      : fallback;

  const elapsedSeconds = Math.round((endedAt - startedAt) / 1000);
  return {
    schema: SESSION_SCHEMA,
    sessionId,
    bookKey: bookKeyFor(bookKey),
    device: "away",
    startedAt: new Date(startedAt).toISOString(),
    endedAt: new Date(endedAt).toISOString(),
    startSpine: Math.max(0, Math.round(number("startSpine", 0))),
    endSpine: Math.max(0, Math.round(number("endSpine", 0))),
    spineCount: Math.max(0, Math.round(number("spineCount", 0))),
    startFraction: clampFraction(number("startFraction", -1)),
    endFraction: clampFraction(number("endFraction", -1)),
    // Active time can never exceed the wall clock it sits inside. A record claiming otherwise is
    // either a bug or a forged payload, and either way must not inflate a reading total.
    activeSeconds: Math.min(Math.max(0, Math.round(number("activeSeconds", 0))), elapsedSeconds + 1),
    advances: Math.max(0, Math.round(number("advances", 0))),
    jumps: Math.max(0, Math.round(number("jumps", 0))),
    partial: raw.partial === true,
  };
}

function clampFraction(value: number): number {
  if (!Number.isFinite(value) || value < 0) {
    return -1; // "unknown", the same convention the desktop store uses
  }
  return Math.min(1, value);
}

/**
 * Merge incoming sessions into the stored set, keyed by sessionId.
 *
 * The phone flushes its outbox on landing and may resend what it already sent, so a repeat must
 * be idempotent. A resend of a session that has since grown (the reader kept reading) replaces
 * the stored one; a stale resend does not shrink it.
 */
export function mergeSessions(
  stored: ReadingSession[],
  incoming: ReadingSession[],
): { sessions: ReadingSession[]; accepted: number; stale: number } {
  const byId = new Map(stored.map((session) => [session.sessionId, session]));
  let accepted = 0;
  let stale = 0;
  for (const session of incoming) {
    const existing = byId.get(session.sessionId);
    if (existing && Date.parse(existing.endedAt) >= Date.parse(session.endedAt)) {
      stale += 1;
      continue;
    }
    byId.set(session.sessionId, session);
    accepted += 1;
  }
  const sessions = [...byId.values()].sort(
    (a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt),
  );
  return { sessions, accepted, stale };
}

/**
 * Whole-book fraction, weighted by each spine document's size — the contract's measure, and the
 * one the desktop computes from the same EPUB entries. @param chapterFraction is the page within
 * spine item @param spine. Returns -1 (the contract's "unknown") when there are no weights.
 */
export function bookFraction(sizes: number[], spine: number, chapterFraction: number): number {
  if (!sizes.length || spine < 0 || spine >= sizes.length) return -1;
  // At least one unit each, as on the desktop, so an empty spacer page still has a place.
  const weights = sizes.map((size) => Math.max(1, Number.isFinite(size) ? size : 0));
  const total = weights.reduce((a, b) => a + b, 0);
  const before = weights.slice(0, spine).reduce((a, b) => a + b, 0);
  const within = Math.min(1, Math.max(0, Number.isFinite(chapterFraction) ? chapterFraction : 0));
  return (before + weights[spine] * within) / total;
}
