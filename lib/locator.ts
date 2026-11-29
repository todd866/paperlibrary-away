/**
 * A portable EPUB reading position.
 *
 * The CFI is exact when it still resolves against the same book bytes. Spine + fraction is the
 * durable fallback across devices and layouts.
 */
export type Locator = {
  /** Index into the EPUB spine. */
  spine: number;
  /** How far through that spine item, 0..1. */
  fraction: number;
  /** Exact EPUB position when available. */
  cfi?: string;
  /** ISO 8601 wall-clock time used for last-write-wins reconciliation. */
  ts: string;
};

const MAX_SPINE_INDEX = 1_000_000;
const MAX_CFI_LENGTH = 16_384;
const MAX_TIMESTAMP_LENGTH = 64;

export function locatorTime(locator: Locator): number {
  return Date.parse(locator.ts);
}

/** Validate untrusted API/blob/IndexedDB input before it participates in reconciliation. */
export function parseLocator(value: unknown): Locator | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  const candidate = value as Partial<Locator>;
  if (
    !Number.isInteger(candidate.spine)
    || (candidate.spine as number) < 0
    || (candidate.spine as number) > MAX_SPINE_INDEX
    || !Number.isFinite(candidate.fraction)
    || (candidate.fraction as number) < 0
    || (candidate.fraction as number) > 1
    || typeof candidate.ts !== "string"
    || candidate.ts.length > MAX_TIMESTAMP_LENGTH
    // A zone-less wall time changes meaning when a device crosses time zones.
    || !/(?:Z|[+-]\d{2}:\d{2})$/i.test(candidate.ts)
    || !Number.isFinite(Date.parse(candidate.ts))
    || (candidate.cfi !== undefined
      && (typeof candidate.cfi !== "string" || candidate.cfi.length > MAX_CFI_LENGTH))
  ) {
    return null;
  }

  return {
    spine: candidate.spine as number,
    fraction: candidate.fraction as number,
    ...(candidate.cfi ? { cfi: candidate.cfi } : {}),
    ts: candidate.ts,
  };
}

/**
 * Total ordering for last-write-wins.
 *
 * Timestamps normally decide. The deterministic tie-break keeps two same-millisecond writes from
 * oscillating between the browser, Blob retries, and the desktop bridge.
 */
export function compareLocators(left: Locator, right: Locator): number {
  const timeDifference = locatorTime(left) - locatorTime(right);
  if (timeDifference !== 0) {
    return timeDifference;
  }
  const spineDifference = left.spine - right.spine;
  if (spineDifference !== 0) {
    return spineDifference;
  }
  const fractionDifference = left.fraction - right.fraction;
  if (fractionDifference !== 0) {
    return fractionDifference < 0 ? -1 : 1;
  }
  const leftCfi = left.cfi ?? "";
  const rightCfi = right.cfi ?? "";
  if (leftCfi < rightCfi) return -1;
  if (leftCfi > rightCfi) return 1;
  // Last resort: the raw timestamp strings. Two ISO spellings of the same instant (with and
  // without milliseconds) parse equal above, but sameLocator sees them as different — without
  // this, compare says "equal" while equality says "no", and a merge can ping-pong formats.
  if (left.ts < right.ts) return -1;
  if (left.ts > right.ts) return 1;
  return 0;
}

export function sameLocator(left: Locator, right: Locator): boolean {
  return left.spine === right.spine
    && left.fraction === right.fraction
    && left.cfi === right.cfi
    && left.ts === right.ts;
}

export function newerLocator(left: Locator | undefined, right: Locator | undefined): Locator | undefined {
  if (!left) return right;
  if (!right) return left;
  return compareLocators(left, right) >= 0 ? left : right;
}

/** Clock skew the server tolerates before treating a timestamp as wrong rather than early. */
const FUTURE_TOLERANCE_MS = 10 * 60_000;

/**
 * Keep the place, not an impossible time. A device whose clock runs a year fast would otherwise
 * win every merge until that date, and every honest read from the phone or the Mac in between
 * would be acknowledged as stale. Rejecting it instead would leave that device retrying forever.
 */
export function withPlausibleTime(locator: Locator, now = Date.now()): Locator {
  return Date.parse(locator.ts) > now + FUTURE_TOLERANCE_MS
    ? { ...locator, ts: new Date(now).toISOString() }
    : locator;
}
