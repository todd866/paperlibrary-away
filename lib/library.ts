import { del, get, list, put } from "@vercel/blob";
import { guessAllowed, recentFailures } from "./guesses";
import { compareLocators, parseLocator, sameLocator, type Locator } from "./locator";
import { mergeSessions, parseSession, type ReadingSession } from "./sessions";

export type { Locator } from "./locator";

/**
 * The book store.
 *
 * Everything here is written with `access: "private"`. That is the whole security model: a
 * public blob URL is permanent and unauthenticated no matter what the app's front door does,
 * so book bytes must only ever reach a reader through a route handler that checked the session
 * first. Nothing in this module returns a blob URL to a caller.
 */

export type BookEntry = {
  id: string;
  title: string;
  author: string;
  bytes: number;
  /** Short SHA-256 digest of the exact EPUB bytes, used only as a cache version. */
  contentVersion?: string;
  /** Blob pathname, not a URL — a URL here would invite handing it to a client. */
  path: string;
};

const MANIFEST = "manifest.json";
const POSITIONS = "positions.json";
const SESSIONS = "sessions.json";

function token(): string {
  const value = process.env.BLOB_READ_WRITE_TOKEN;
  if (!value) {
    throw new Error("BLOB_READ_WRITE_TOKEN must be set");
  }
  return value;
}

type JsonSnapshot<T> = {
  value: T;
  /** Null means the blob genuinely does not exist, not that its read failed. */
  etag: string | null;
};

async function readJsonSnapshot<T>(pathname: string, fallback: T): Promise<JsonSnapshot<T>> {
  // useCache:false — these files change in place and reconciliation must read the origin version.
  // `get` returns null for a genuinely absent object. Operational/auth/JSON errors deliberately
  // escape: treating an uncertain read as `{}` and then overwriting the blob erases good state.
  const result = await get(pathname, { access: "private", useCache: false, token: token() });
  if (!result) {
    return { value: fallback, etag: null };
  }
  return {
    value: (await new Response(result.stream).json()) as T,
    etag: result.blob.etag,
  };
}

async function readJson<T>(pathname: string, fallback: T): Promise<T> {
  return (await readJsonSnapshot(pathname, fallback)).value;
}

/**
 * Blob's `get()` reports a WEAK validator (`W/"…"`), but `ifMatch` on a state-changing PUT
 * uses strong comparison (RFC 9110), under which a weak ETag matches nothing — so passing the
 * tag through verbatim makes every conditional write fail against every state, including the
 * exact snapshot it just read. Strip the weakness marker; the hex identity is what must match.
 */
export function strongEtag(etag: string): string {
  return etag.replace(/^W\//, "");
}

async function writeJson(
  pathname: string,
  value: unknown,
  condition: { etag?: string; createOnly?: boolean } = {},
): Promise<void> {
  await put(pathname, JSON.stringify(value, null, 2), {
    access: "private",
    contentType: "application/json",
    addRandomSuffix: false,
    allowOverwrite: condition.createOnly ? false : true,
    ...(condition.etag ? { ifMatch: strongEtag(condition.etag) } : {}),
    token: token(),
  });
}

export async function readManifest(): Promise<BookEntry[]> {
  return readJson<BookEntry[]>(MANIFEST, []);
}

export async function writeManifest(books: BookEntry[]): Promise<void> {
  await writeJson(MANIFEST, books);
}

export async function readPositions(): Promise<Record<string, Locator>> {
  return (await readPositionsSnapshot()).positions;
}

async function readPositionsSnapshot(): Promise<{ positions: Record<string, Locator>; etag: string | null }> {
  const snapshot = await readJsonSnapshot<Record<string, unknown>>(POSITIONS, {});
  if (!snapshot.value || typeof snapshot.value !== "object" || Array.isArray(snapshot.value)) {
    throw new Error("positions.json is not an object");
  }
  const positions: Record<string, Locator> = {};
  for (const [bookId, value] of Object.entries(snapshot.value)) {
    const locator = parseLocator(value);
    if (!locator) {
      throw new Error(`positions.json contains an invalid locator for ${bookId}`);
    }
    positions[bookId] = locator;
  }
  return { positions, etag: snapshot.etag };
}

export type PositionUpdate = { bookId: string; locator: Locator };
export type PositionMergeResult = {
  positions: Record<string, Locator>;
  accepted: number;
  stale: number;
  attempts: number;
};

function containsUpdates(positions: Record<string, Locator>, updates: PositionUpdate[]): boolean {
  return updates.every(({ bookId, locator }) => {
    const current = positions[bookId];
    return Boolean(current && compareLocators(current, locator) >= 0);
  });
}

/**
 * Merge a whole client batch with optimistic concurrency.
 *
 * Vercel Blob exposes the ETag used by `get()` and conditional `put(..., { ifMatch })`. Every
 * contender therefore either writes on top of the exact snapshot it read, or retries against the
 * winner. A slow older request can no longer finish last and rewind the file.
 */
export async function mergePositions(updates: PositionUpdate[]): Promise<PositionMergeResult> {
  const maxAttempts = 6;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const snapshot = await readPositionsSnapshot();
    const positions = { ...snapshot.positions };
    let accepted = 0;
    let stale = 0;
    let changed = false;

    for (const { bookId, locator } of updates) {
      const existing = positions[bookId];
      if (existing && compareLocators(locator, existing) < 0) {
        stale += 1;
        continue;
      }
      accepted += 1;
      if (!existing || !sameLocator(existing, locator)) {
        positions[bookId] = locator;
        changed = true;
      }
    }

    if (!changed) {
      return { positions, accepted, stale, attempts: attempt };
    }

    try {
      await writeJson(
        POSITIONS,
        positions,
        snapshot.etag ? { etag: snapshot.etag } : { createOnly: true },
      );
      return { positions, accepted, stale, attempts: attempt };
    } catch (writeError) {
      // A failed response can be either a clean ETag conflict or an ambiguous network failure
      // after Blob committed the write. Re-read once: newer state means retry/ack; an unchanged
      // snapshot means this was a real operational failure and must surface as a 5xx.
      let current: Awaited<ReturnType<typeof readPositionsSnapshot>>;
      try {
        current = await readPositionsSnapshot();
      } catch {
        throw writeError;
      }
      if (containsUpdates(current.positions, updates)) {
        return { positions: current.positions, accepted, stale, attempts: attempt };
      }
      if (current.etag !== snapshot.etag) {
        continue;
      }
      throw writeError;
    }
  }
  throw new Error("positions.json stayed contended after six merge attempts");
}

/** Compatibility helper for one-at-a-time callers. */
export async function mergePosition(bookId: string, locator: Locator): Promise<Record<string, Locator>> {
  return (await mergePositions([{ bookId, locator }])).positions;
}

/** A readable stream of one book's bytes, for an already-authenticated reader. */
export async function openBook(entry: BookEntry): Promise<ReadableStream | null> {
  const result = await get(entry.path, { access: "private", token: token() });
  return result?.stream ?? null;
}

/**
 * Margin notes for a book: `notes/<id>.json` plus its pictures under `notes/<id>/`, written by
 * scripts/annotate.mjs. `notes/index.json` maps book id -> notes version so the shelf can give
 * the reader an immutable, cacheable URL.
 */
export async function readNotesIndex(): Promise<Record<string, string>> {
  return readJson<Record<string, string>>("notes/index.json", {});
}

export async function openNotesFile(pathname: string): Promise<ReadableStream | null> {
  const result = await get(pathname, { access: "private", token: token() });
  return result?.stream ?? null;
}

export async function findBook(id: string): Promise<BookEntry | undefined> {
  return (await readManifest()).find((book) => book.id === id);
}

export async function listStored(): Promise<string[]> {
  const { blobs } = await list({ token: token() });
  return blobs.map((blob) => blob.pathname);
}

export async function removeStored(pathname: string): Promise<void> {
  await del(pathname, { token: token() });
}

/**
 * Reading sittings recorded on the phone.
 *
 * Stored beside the positions rather than inside them. A position is a place; a session is
 * reading-activity history, which is a different class of data, and mixing them would put
 * timestamps of when the reader was awake into the file the desktop pulls on a 30-second timer.
 *
 * A record that fails validation is dropped rather than throwing: unlike a position, a corrupt
 * session costs a row in a history panel, not the reader's place in a book.
 */
export async function readSessions(): Promise<ReadingSession[]> {
  const raw = await readJson<unknown[]>(SESSIONS, []);
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.map(parseSession).filter((session): session is ReadingSession => session !== null);
}

export type SessionMergeResult = {
  sessions: ReadingSession[];
  accepted: number;
  stale: number;
  attempts: number;
};

/**
 * Merge a client batch with the same optimistic concurrency the positions use: write on top of
 * the exact snapshot that was read, or retry against the winner. Without it, two flushes landing
 * together lose one of them.
 */
export async function mergeReadingSessions(incoming: ReadingSession[]): Promise<SessionMergeResult> {
  const MAX_ATTEMPTS = 4;
  let lastError: unknown = null;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    const snapshot = await readJsonSnapshot<unknown[]>(SESSIONS, []);
    const stored = (Array.isArray(snapshot.value) ? snapshot.value : [])
      .map(parseSession)
      .filter((session): session is ReadingSession => session !== null);
    const merged = mergeSessions(stored, incoming);
    if (merged.accepted === 0) {
      return { ...merged, attempts: attempt }; // nothing new; no need to write at all
    }
    try {
      await writeJson(SESSIONS, merged.sessions, snapshot.etag ? { etag: snapshot.etag } : { createOnly: true });
      return { ...merged, attempts: attempt };
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError ?? new Error("Could not merge reading sessions");
}

const GUESSES = "auth-failures.json";

/**
 * Claim one passphrase attempt before the passphrase is checked.
 *
 * The attempt is written first, with the same compare-and-swap as positions, so parallel guesses
 * each spend a slot rather than all reading one count and slipping past the limit together. A
 * storage error escapes: the caller refuses the attempt rather than check it unrecorded, and a
 * failed read never becomes an empty log written back over the real one.
 */
export async function reserveGuess(now: number): Promise<{ allowed: true } | { allowed: false; retryAt: number }> {
  for (let attempt = 1; attempt <= 6; attempt += 1) {
    const snapshot = await readJsonSnapshot<unknown>(GUESSES, []);
    const failures = recentFailures(snapshot.value, now);
    const verdict = guessAllowed(failures, now);
    if (!verdict.allowed) return { allowed: false, retryAt: verdict.retryAt! };
    try {
      await writeJson(GUESSES, [...failures, now], snapshot.etag ? { etag: snapshot.etag } : { createOnly: true });
      return { allowed: true };
    } catch (writeError) {
      const current = await readJsonSnapshot<unknown>(GUESSES, []);
      if (current.etag !== snapshot.etag) continue; // another attempt landed first; count again
      throw writeError;
    }
  }
  throw new Error("auth-failures.json stayed contended");
}

/** Give back the slot a correct passphrase reserved. Best effort: at worst one slot stays spent. */
export async function releaseGuess(at: number): Promise<void> {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const snapshot = await readJsonSnapshot<unknown>(GUESSES, []);
    const failures = Array.isArray(snapshot.value) ? [...snapshot.value] : [];
    const index = failures.lastIndexOf(at);
    if (index < 0 || !snapshot.etag) return;
    failures.splice(index, 1);
    try {
      await writeJson(GUESSES, failures, { etag: snapshot.etag });
      return;
    } catch {
      // Contended: read again.
    }
  }
}
