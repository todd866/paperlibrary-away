/**
 * Accumulates what happened while a book was open, and turns it into session records.
 *
 * Kept out of the React component so the rules -- what counts as a sitting, what counts as active
 * time -- are testable without a DOM, a rendition, or a network. The component only feeds it
 * observations and asks it to flush.
 *
 * The events themselves stay in memory; the sittings built from them are queued durably by the
 * store after every page (see queueSittings), so history read offline survives the book closing.
 */
import { bookKeyFor, sessionsFromEvents, type ReadingSession, type SessionEvent } from "./sessions";

export class SessionTracker {
  private events: SessionEvent[] = [];
  private lastSpine = -1;

  constructor(
    private readonly sessionId: string,
    private readonly title: string,
    private readonly spineCount: number,
    private readonly now: () => number = () => Date.now(),
  ) {}

  /**
   * Note where the reader is.
   *
   * A move of more than one spine item is a jump rather than a page turn: someone who went from
   * chapter 3 to chapter 31 navigated there. That distinction is what lets the panel say
   * "browsed" instead of reporting a lookup as reading.
   */
  record(spine: number, fraction: number): void {
    if (!Number.isFinite(spine) || spine < 0) {
      return;
    }
    const jumped = this.lastSpine >= 0 && Math.abs(spine - this.lastSpine) > 1;
    this.events.push({
      at: this.now(),
      spine,
      fraction: Number.isFinite(fraction) ? fraction : -1,
      kind: jumped ? "jump" : "advance",
    });
    this.lastSpine = spine;
  }

  /**
   * The sittings so far.
   *
   * Non-destructive: a flush that never reaches the server must not have thrown the history away,
   * and re-sending is safe because merge is keyed by session id.
   */
  sessions(): ReadingSession[] {
    return sessionsFromEvents(this.sessionId, bookKeyFor(this.title), this.spineCount, this.events);
  }

  /** True when there is anything worth sending. */
  hasEvents(): boolean {
    return this.events.length > 0;
  }
}
