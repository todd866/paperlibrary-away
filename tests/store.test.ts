import "fake-indexeddb/auto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Locator } from "../lib/locator";
import type { ReadingSession } from "../lib/sessions";
import {
  adoptIfNewer,
  flushOutbox,
  loadLocator,
  pendingOutboxCount,
  queueSittings,
  resetStoreForTests,
  saveLocator,
} from "../lib/store";

const DB_NAME = "away";

function locator(
  ts: string,
  overrides: Partial<Locator> = {},
): Locator {
  return {
    spine: 4,
    fraction: 0.25,
    cfi: "epubcfi(/6/10!/4/2/2)",
    ts,
    ...overrides,
  };
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function transactionComplete(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error ?? new Error("transaction aborted"));
  });
}

async function deleteTestDatabase(): Promise<void> {
  await requestResult(indexedDB.deleteDatabase(DB_NAME));
}

async function readStoredPair(bookId: string): Promise<{
  position: unknown;
  outbox: unknown;
}> {
  const db = await requestResult(indexedDB.open(DB_NAME));
  try {
    const transaction = db.transaction(["positions", "outbox"], "readonly");
    const positionRequest = transaction.objectStore("positions").get(bookId);
    const outboxRequest = transaction.objectStore("outbox").get(bookId);
    await transactionComplete(transaction);
    return {
      position: positionRequest.result,
      outbox: outboxRequest.result,
    };
  } finally {
    db.close();
  }
}

function okResponse(
  positions: Record<string, Locator>,
  acked: string[],
): Response {
  return new Response(JSON.stringify({ positions, acked }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

describe("offline position store", () => {
  beforeEach(async () => {
    await resetStoreForTests();
    await deleteTestDatabase();
    vi.stubGlobal("navigator", { onLine: true });
  });

  afterEach(async () => {
    await resetStoreForTests();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("commits the local position and its outbox item in one transaction", async () => {
    const transactionSpy = vi.spyOn(IDBDatabase.prototype, "transaction");
    const saved = locator("2026-07-27T08:00:00.000Z");

    await saveLocator("book-atomic", saved);

    const matchingWrites = transactionSpy.mock.calls.filter(
      ([stores, mode]) => Array.isArray(stores)
        && stores.join(",") === "positions,outbox"
        && mode === "readwrite",
    );
    expect(matchingWrites).toHaveLength(1);

    const stored = await readStoredPair("book-atomic");
    expect(stored).toEqual({ position: saved, outbox: saved });
  });

  it("rolls the position back if staging the matching outbox item aborts", async () => {
    const realPut = IDBObjectStore.prototype.put;
    vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
      this: IDBObjectStore,
      value: unknown,
      key?: IDBValidKey,
    ): IDBRequest<IDBValidKey> {
      if (this.name === "outbox") {
        this.transaction.abort();
        return {} as IDBRequest<IDBValidKey>;
      }
      return key === undefined
        ? realPut.call(this, value)
        : realPut.call(this, value, key);
    });

    await expect(
      saveLocator("book-abort", locator("2026-07-27T08:00:00.000Z")),
    ).rejects.toThrow();

    expect(await readStoredPair("book-abort")).toEqual({
      position: undefined,
      outbox: undefined,
    });
  });

  it("does not lose a newer checkpoint saved while an older flush is in flight", async () => {
    const first = locator("2026-07-27T08:00:00.000Z", { fraction: 0.2 });
    const second = locator("2026-07-27T08:01:00.000Z", { fraction: 0.6 });
    let resolveFirst!: (response: Response) => void;
    const firstResponse = new Promise<Response>((resolve) => {
      resolveFirst = resolve;
    });
    const fetchMock = vi.fn<typeof fetch>()
      .mockReturnValueOnce(firstResponse)
      .mockResolvedValueOnce(okResponse({ "book-flight": second }, ["book-flight"]));
    vi.stubGlobal("fetch", fetchMock);

    await saveLocator("book-flight", first);
    const flushing = flushOutbox("online");
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    await saveLocator("book-flight", second);
    resolveFirst(okResponse({ "book-flight": first }, ["book-flight"]));

    await expect(flushing).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(
      JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string),
    ).toMatchObject({
      updates: [{ bookId: "book-flight", locator: first }],
    });
    expect(
      JSON.parse(fetchMock.mock.calls[1]?.[1]?.body as string),
    ).toMatchObject({
      updates: [{ bookId: "book-flight", locator: second }],
    });
    expect(await loadLocator("book-flight")).toEqual(second);
    expect(await pendingOutboxCount()).toBe(0);
  });

  it("batches large queues below the keepalive body budget", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const payload = JSON.parse(String(init?.body)) as {
        updates: Array<{ bookId: string; locator: Locator }>;
      };
      return okResponse(
        Object.fromEntries(payload.updates.map(({ bookId, locator: saved }) => [bookId, saved])),
        payload.updates.map(({ bookId }) => bookId),
      );
    });
    vi.stubGlobal("fetch", fetchMock);
    for (let index = 0; index < 8; index += 1) {
      await saveLocator(`book-large-${index}`, locator(
        `2026-07-27T08:00:0${index}.000Z`,
        { cfi: `epubcfi(${`x${index}`.repeat(7_500)})` },
      ));
    }

    await expect(flushOutbox("online")).resolves.toBe(true);

    expect(fetchMock.mock.calls.length).toBeGreaterThan(1);
    for (const [, init] of fetchMock.mock.calls) {
      expect(new TextEncoder().encode(String(init?.body)).byteLength).toBeLessThanOrEqual(48 * 1024);
      expect(init?.keepalive).toBe(true);
    }
    expect(await pendingOutboxCount()).toBe(0);
  });

  it("coalesces simultaneous flush calls into one in-flight request", async () => {
    const saved = locator("2026-07-27T08:00:00.000Z");
    let resolveRequest!: (response: Response) => void;
    const pendingResponse = new Promise<Response>((resolve) => {
      resolveRequest = resolve;
    });
    const fetchMock = vi.fn<typeof fetch>().mockReturnValue(pendingResponse);
    vi.stubGlobal("fetch", fetchMock);
    await saveLocator("book-single-flight", saved);

    const firstFlush = flushOutbox("online");
    const secondFlush = flushOutbox("visible");

    expect(secondFlush).toBe(firstFlush);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    resolveRequest(okResponse({ "book-single-flight": saved }, ["book-single-flight"]));
    await expect(Promise.all([firstFlush, secondFlush])).resolves.toEqual([true, true]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await pendingOutboxCount()).toBe(0);
  });

  it("retains the outbox and local position when upload fails", async () => {
    const saved = locator("2026-07-27T08:00:00.000Z");
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response("temporarily unavailable", { status: 503 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await saveLocator("book-retry", saved);

    await expect(flushOutbox("online")).resolves.toBe(false);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await loadLocator("book-retry")).toEqual(saved);
    expect(await pendingOutboxCount()).toBe(1);
    expect(await readStoredPair("book-retry")).toEqual({
      position: saved,
      outbox: saved,
    });
  });

  it("adopts only genuinely newer server state without rewriting the outbox", async () => {
    const queued = locator("2026-07-27T08:00:00.000Z", { fraction: 0.4 });
    const stale = locator("2026-07-27T07:59:00.000Z", { fraction: 0.9 });
    const newer = locator("2026-07-27T08:02:00.000Z", { fraction: 0.1 });
    await saveLocator("book-adopt", queued);

    await expect(adoptIfNewer("book-adopt", stale)).resolves.toEqual(queued);
    await expect(adoptIfNewer("book-adopt", newer)).resolves.toEqual(newer);
    await expect(
      adoptIfNewer("book-adopt", {
        ...newer,
        fraction: 2,
      }),
    ).resolves.toEqual(newer);

    expect(await loadLocator("book-adopt")).toEqual(newer);
    expect(await readStoredPair("book-adopt")).toEqual({
      position: newer,
      outbox: queued,
    });
    await expect(saveLocator("book-adopt", stale)).resolves.toBe(false);
  });
});

function sitting(id: string, advances: number): ReadingSession {
  return {
    schema: "paperlibrary.reading_session.v1", sessionId: id, bookKey: "platoonleader", device: "away",
    startedAt: "2026-10-29T08:00:00.000Z", endedAt: `2026-10-29T08:${String(advances).padStart(2, "0")}:00.000Z`,
    startSpine: 3, endSpine: 4, spineCount: 36, startFraction: 0.1, endFraction: 0.12,
    activeSeconds: advances * 30, advances, jumps: 0, partial: false,
  } as ReadingSession;
}

describe("offline sittings", () => {
  beforeEach(async () => {
    await resetStoreForTests();
    await deleteTestDatabase();
    vi.stubGlobal("navigator", { onLine: true });
  });

  afterEach(async () => {
    await resetStoreForTests();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const sessionsOk = () => new Response(JSON.stringify({ accepted: 1, stale: 0, acked: [], rejected: 0 }), { status: 200 });

  it("keeps a sitting read offline until the server takes it", async () => {
    await queueSittings([sitting("s1", 5)]);
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("Failed to fetch"); }));
    expect(await flushOutbox("test")).toBe(false);
    expect(await pendingOutboxCount()).toBe(1);

    const fetchMock = vi.fn(async () => sessionsOk());
    vi.stubGlobal("fetch", fetchMock);
    expect(await flushOutbox("test")).toBe(true);
    expect(await pendingOutboxCount()).toBe(0);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/sessions");
    expect(JSON.parse(String(init.body)).sessions[0].sessionId).toBe("s1");
  });

  it("keeps a server error queued", async () => {
    await queueSittings([sitting("s1", 5)]);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("no", { status: 503 })));
    expect(await flushOutbox("test")).toBe(false);
    expect(await pendingOutboxCount()).toBe(1);
  });

  it("does not drop a sitting that grew while it was being sent", async () => {
    await queueSittings([sitting("s1", 5)]);
    let release!: (response: Response) => void;
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn((_url: string, init: RequestInit) => {
      calls.push(String(init.body));
      if (calls.length === 1) return new Promise<Response>((resolve) => { release = resolve; });
      return Promise.resolve(sessionsOk());
    }));
    const flushing = flushOutbox("test");
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    await queueSittings([sitting("s1", 9)]);
    release(sessionsOk());
    expect(await flushing).toBe(true);
    // The grown sitting went up on a second pass rather than being deleted as already sent.
    expect(JSON.parse(calls[1]).sessions[0].advances).toBe(9);
    expect(await pendingOutboxCount()).toBe(0);
  });
});
