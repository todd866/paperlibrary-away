"use client";

import {
  compareLocators,
  parseLocator,
  sameLocator,
  type Locator,
} from "./locator";
import type { ReadingSession } from "./sessions";

/**
 * The phone's durable position and upload outbox.
 *
 * Position + outbox are one IndexedDB transaction. Uploads are single-flight, and an ACK only
 * removes the exact locator that was sent. Those three properties are what make a page saved
 * during an in-flight reconnect impossible to lose.
 *
 * Reading sittings ride the same queue. A flight is exactly when they are recorded with no
 * signal, so holding them in memory alone lost them whenever the book closed before landing.
 */

const DB_NAME = "away";
const DB_VERSION = 2;
const POSITIONS = "positions";
const OUTBOX = "outbox";
const SITTINGS = "sittings";
const MAX_DRAIN_PASSES = 8;
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_BATCH_ENTRIES = 64;
const KEEPALIVE_BODY_BUDGET_BYTES = 48 * 1024;
const RETRY_DELAYS_MS = [1_000, 5_000, 15_000, 60_000];

let databasePromise: Promise<IDBDatabase> | null = null;
let activeFlush: Promise<boolean> | null = null;
let flushRequested = false;
let requestedReason = "unspecified";
let retryAttempt = 0;
let retryTimer: ReturnType<typeof setTimeout> | null = null;

function open(): Promise<IDBDatabase> {
  if (databasePromise) {
    return databasePromise;
  }
  databasePromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(POSITIONS)) {
        db.createObjectStore(POSITIONS);
      }
      if (!db.objectStoreNames.contains(OUTBOX)) {
        db.createObjectStore(OUTBOX);
      }
      if (!db.objectStoreNames.contains(SITTINGS)) {
        db.createObjectStore(SITTINGS);
      }
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        db.close();
        databasePromise = null;
      };
      resolve(db);
    };
    request.onerror = () => {
      databasePromise = null;
      reject(request.error);
    };
    request.onblocked = () => {
      databasePromise = null;
      reject(new Error("Away storage upgrade was blocked"));
    };
  });
  return databasePromise;
}

function transactionError(tx: IDBTransaction): DOMException | Error {
  return tx.error ?? new Error("Away storage transaction failed");
}

/** Save locally and enqueue atomically, without allowing a late async callback to rewind state. */
export async function saveLocator(bookId: string, locator: Locator): Promise<boolean> {
  const valid = parseLocator(locator);
  if (!valid) {
    throw new Error("Refusing to save an invalid reading locator");
  }
  const db = await open();
  return new Promise<boolean>((resolve, reject) => {
    const tx = db.transaction([POSITIONS, OUTBOX], "readwrite");
    const positions = tx.objectStore(POSITIONS);
    const outbox = tx.objectStore(OUTBOX);
    const get = positions.get(bookId);
    let saved = false;
    get.onsuccess = () => {
      const current = parseLocator(get.result);
      if (!current || compareLocators(valid, current) >= 0) {
        positions.put(valid, bookId);
        outbox.put(valid, bookId);
        saved = true;
      }
    };
    tx.oncomplete = () => resolve(saved);
    tx.onerror = () => reject(transactionError(tx));
    tx.onabort = () => reject(transactionError(tx));
  });
}

export async function loadLocator(bookId: string): Promise<Locator | undefined> {
  const db = await open();
  return new Promise<Locator | undefined>((resolve, reject) => {
    const tx = db.transaction(POSITIONS, "readonly");
    const request = tx.objectStore(POSITIONS).get(bookId);
    let result: Locator | undefined;
    request.onsuccess = () => {
      result = parseLocator(request.result) ?? undefined;
    };
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(transactionError(tx));
    tx.onabort = () => reject(transactionError(tx));
  });
}

/** Adopt a server locator only when it is genuinely newer than what this device knows. */
export async function adoptIfNewer(bookId: string, incoming: Locator | null): Promise<Locator | undefined> {
  const valid = parseLocator(incoming);
  if (!valid) {
    return loadLocator(bookId);
  }
  const db = await open();
  return new Promise<Locator | undefined>((resolve, reject) => {
    const tx = db.transaction(POSITIONS, "readwrite");
    const store = tx.objectStore(POSITIONS);
    const request = store.get(bookId);
    let result: Locator = valid;
    request.onsuccess = () => {
      const local = parseLocator(request.result);
      if (local && compareLocators(local, valid) >= 0) {
        result = local;
      } else {
        store.put(valid, bookId);
      }
    };
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(transactionError(tx));
    tx.onabort = () => reject(transactionError(tx));
  });
}

type OutboxEntry = { bookId: string; locator: Locator };

async function readOutbox(): Promise<OutboxEntry[]> {
  const db = await open();
  return new Promise<OutboxEntry[]>((resolve, reject) => {
    const tx = db.transaction(OUTBOX, "readonly");
    const entries: OutboxEntry[] = [];
    const request = tx.objectStore(OUTBOX).openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) {
        return;
      }
      const locator = parseLocator(cursor.value);
      if (locator) {
        entries.push({ bookId: String(cursor.key), locator });
      }
      cursor.continue();
    };
    tx.oncomplete = () => resolve(entries);
    tx.onerror = () => reject(transactionError(tx));
    tx.onabort = () => reject(transactionError(tx));
  });
}

/**
 * Reconcile the canonical response, then remove only sent versions that are still current in the
 * outbox. A page saved while the request was in flight has a different value and remains queued.
 */
async function acknowledge(
  sent: OutboxEntry[],
  acknowledgedBookIds: Set<string>,
  canonical: Record<string, unknown>,
): Promise<void> {
  const db = await open();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction([POSITIONS, OUTBOX], "readwrite");
    const positions = tx.objectStore(POSITIONS);
    const outbox = tx.objectStore(OUTBOX);

    for (const [bookId, value] of Object.entries(canonical)) {
      const server = parseLocator(value);
      if (!server) continue;
      const getLocal = positions.get(bookId);
      getLocal.onsuccess = () => {
        const local = parseLocator(getLocal.result);
        if (!local || compareLocators(server, local) > 0) {
          positions.put(server, bookId);
        }
      };
    }

    for (const entry of sent) {
      if (!acknowledgedBookIds.has(entry.bookId)) continue;
      const getQueued = outbox.get(entry.bookId);
      getQueued.onsuccess = () => {
        const queued = parseLocator(getQueued.result);
        if (queued && sameLocator(queued, entry.locator)) {
          outbox.delete(entry.bookId);
        }
      };
    }

    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(transactionError(tx));
    tx.onabort = () => reject(transactionError(tx));
  });
}

async function fetchWithTimeout(input: RequestInfo | URL, init: RequestInit): Promise<Response> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timeout);
  }
}

function uploadBatch(entries: OutboxEntry[], reason: string): {
  entries: OutboxEntry[];
  body: string;
  keepalive: boolean;
} {
  let selected: OutboxEntry[] = [];
  let body = "";
  for (const entry of entries.slice(0, MAX_BATCH_ENTRIES)) {
    const candidate = [...selected, entry];
    const candidateBody = JSON.stringify({
      updates: candidate,
      sync: {
        reason,
        online: typeof navigator === "undefined" ? true : navigator.onLine,
      },
    });
    const bytes = new TextEncoder().encode(candidateBody).byteLength;
    if (selected.length > 0 && bytes > KEEPALIVE_BODY_BUDGET_BYTES) {
      break;
    }
    selected = candidate;
    body = candidateBody;
  }
  return {
    entries: selected,
    body,
    // Oversized-but-valid locators can still drain in the foreground. Only bounded requests use
    // keepalive, whose browser quota is commonly shared and capped near 64 KiB.
    keepalive: new TextEncoder().encode(body).byteLength <= KEEPALIVE_BODY_BUDGET_BYTES,
  };
}

/** Queue the latest form of each sitting. A later snapshot of the same sitting replaces it. */
export async function queueSittings(sittings: ReadingSession[]): Promise<void> {
  if (sittings.length === 0) return;
  const db = await open();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(SITTINGS, "readwrite");
    const store = tx.objectStore(SITTINGS);
    for (const sitting of sittings) store.put(sitting, sitting.sessionId);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(transactionError(tx));
    tx.onabort = () => reject(transactionError(tx));
  });
}

async function readSittings(): Promise<ReadingSession[]> {
  const db = await open();
  return new Promise<ReadingSession[]>((resolve, reject) => {
    const tx = db.transaction(SITTINGS, "readonly");
    const request = tx.objectStore(SITTINGS).getAll();
    let result: ReadingSession[] = [];
    request.onsuccess = () => { result = request.result as ReadingSession[]; };
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(transactionError(tx));
    tx.onabort = () => reject(transactionError(tx));
  });
}

/**
 * Send queued sittings. A 2xx with a readable reply removes each sent sitting unless it grew while
 * the request was in flight. The server acknowledges the valid ones and drops the rest, which
 * could never be accepted; either way the copy here is done with.
 */
async function drainSittings(reason: string): Promise<boolean> {
  for (let pass = 0; pass < MAX_DRAIN_PASSES; pass += 1) {
    const queued = await readSittings();
    if (queued.length === 0) return true;
    const sent = queued.slice(0, MAX_BATCH_ENTRIES);
    const body = JSON.stringify({
      sessions: sent,
      sync: { reason, online: typeof navigator === "undefined" ? true : navigator.onLine },
    });
    let response: Response;
    try {
      response = await fetchWithTimeout("/api/sessions", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body,
        keepalive: new TextEncoder().encode(body).byteLength <= KEEPALIVE_BODY_BUDGET_BYTES,
      });
      if (!response.ok) return false;
      await response.json();
    } catch {
      return false;
    }
    const db = await open();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(SITTINGS, "readwrite");
      const store = tx.objectStore(SITTINGS);
      for (const sitting of sent) {
        const get = store.get(sitting.sessionId);
        get.onsuccess = () => {
          if (JSON.stringify(get.result) === JSON.stringify(sitting)) store.delete(sitting.sessionId);
        };
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(transactionError(tx));
      tx.onabort = () => reject(transactionError(tx));
    });
  }
  return (await readSittings()).length === 0;
}

async function drainOutbox(reason: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    return false;
  }
  // Places first: they are what the next device needs to carry on reading.
  return await drainPositions(reason) && await drainSittings(reason);
}

async function drainPositions(reason: string): Promise<boolean> {
  for (let pass = 0; pass < MAX_DRAIN_PASSES; pass += 1) {
    const entries = await readOutbox();
    if (entries.length === 0) {
      return true;
    }
    const batch = uploadBatch(entries, reason);

    let response: Response;
    try {
      response = await fetchWithTimeout("/api/position", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: batch.body,
        // Allows the final small checkpoint to survive pagehide/backgrounding.
        keepalive: batch.keepalive,
      });
    } catch {
      return false;
    }
    if (!response.ok) {
      return false;
    }

    let payload: { positions?: Record<string, unknown>; acked?: unknown };
    try {
      payload = await response.json();
    } catch {
      // A 200 without its acknowledgement is ambiguous. Repeating is safe; deleting is not.
      return false;
    }
    const acknowledged = Array.isArray(payload.acked)
      ? new Set(payload.acked.filter((value): value is string => typeof value === "string"))
      // Backward compatibility during a rolling deploy from the original all-or-nothing API.
      : new Set(batch.entries.map((entry) => entry.bookId));
    await acknowledge(batch.entries, acknowledged, payload.positions ?? {});
  }

  // A reader can keep creating checkpoints faster than a distant region accepts them. Leave the
  // tail queued and let the next scheduled pass continue instead of monopolising the main thread.
  return (await readOutbox()).length === 0;
}

function clearRetry(): void {
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
}

function scheduleRetry(): void {
  if (
    retryTimer
    || typeof window === "undefined"
    || (typeof navigator !== "undefined" && navigator.onLine === false)
  ) {
    return;
  }
  const delay = RETRY_DELAYS_MS[Math.min(retryAttempt, RETRY_DELAYS_MS.length - 1)];
  retryAttempt += 1;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    void flushOutbox("retry");
  }, delay);
}

/**
 * Drain once at a time. Calls made during a request set `flushRequested`, so a new checkpoint
 * written at the ACK boundary gets another pass instead of being stranded until the next launch.
 */
export function flushOutbox(reason = "unspecified"): Promise<boolean> {
  flushRequested = true;
  requestedReason = reason;
  if (activeFlush) {
    return activeFlush;
  }

  activeFlush = (async () => {
    let ok = true;
    while (flushRequested) {
      flushRequested = false;
      ok = await drainOutbox(requestedReason);
      if (!ok) {
        flushRequested = false;
        scheduleRetry();
        return false;
      }
    }
    retryAttempt = 0;
    clearRetry();
    return true;
  })().finally(() => {
    activeFlush = null;
    // A request can arrive in the tiny gap after the loop condition and before this finalizer.
    if (flushRequested) {
      void flushOutbox("coalesced");
    }
  });
  return activeFlush;
}

export async function pendingOutboxCount(): Promise<number> {
  return (await readOutbox()).length + (await readSittings()).length;
}

/** Ask iOS not to evict the books between trips. Granted for home-screen apps. */
export async function requestPersistence(): Promise<boolean> {
  if (!navigator.storage?.persist) {
    return false;
  }
  if (await navigator.storage.persisted()) {
    return true;
  }
  return navigator.storage.persist();
}

/** Test-only lifecycle hook; harmless if a browser dev console calls it. */
export async function resetStoreForTests(): Promise<void> {
  clearRetry();
  retryAttempt = 0;
  flushRequested = false;
  if (activeFlush) {
    await activeFlush.catch(() => false);
  }
  const db = databasePromise ? await databasePromise.catch(() => null) : null;
  db?.close();
  databasePromise = null;
}
