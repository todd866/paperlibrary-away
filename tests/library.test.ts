import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Locator } from "../lib/locator";

const blob = vi.hoisted(() => ({
  del: vi.fn(),
  get: vi.fn(),
  list: vi.fn(),
  put: vi.fn(),
}));

vi.mock("@vercel/blob", () => blob);

import { mergePositions, readPositions } from "../lib/library";

function locator(
  ts: string,
  overrides: Partial<Locator> = {},
): Locator {
  return {
    spine: 2,
    fraction: 0.4,
    ts,
    ...overrides,
  };
}

function snapshot(
  value: Record<string, Locator>,
  etag: string,
): {
  stream: ReadableStream<Uint8Array>;
  blob: { etag: string };
} {
  const stream = new Response(JSON.stringify(value)).body;
  if (!stream) {
    throw new Error("Response body streams are unavailable in this test runtime");
  }
  return { stream, blob: { etag } };
}

describe("position Blob reconciliation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.BLOB_READ_WRITE_TOKEN = "test-token";
  });

  afterEach(() => {
    delete process.env.BLOB_READ_WRITE_TOKEN;
  });

  it("retries a failed compare-and-swap against the winning ETag", async () => {
    const existing = locator("2026-07-27T07:00:00.000Z");
    const concurrent = locator("2026-07-27T07:30:00.000Z", { spine: 8 });
    const update = locator("2026-07-27T08:00:00.000Z", { fraction: 0.8 });
    const initial = { existing };
    const afterConflict = { existing, concurrent };
    const conflict = new Error("precondition failed");

    blob.get
      .mockResolvedValueOnce(snapshot(initial, "etag-1"))
      .mockResolvedValueOnce(snapshot(afterConflict, "etag-2"))
      .mockResolvedValueOnce(snapshot(afterConflict, "etag-2"));
    blob.put
      .mockRejectedValueOnce(conflict)
      .mockResolvedValueOnce({});

    const result = await mergePositions([{ bookId: "updated", locator: update }]);

    expect(result).toEqual({
      positions: { existing, concurrent, updated: update },
      accepted: 1,
      stale: 0,
      attempts: 2,
    });
    expect(blob.get).toHaveBeenCalledTimes(3);
    expect(blob.put).toHaveBeenCalledTimes(2);
    expect(blob.put.mock.calls[0]?.[2]).toMatchObject({
      access: "private",
      ifMatch: "etag-1",
      token: "test-token",
    });
    expect(blob.put.mock.calls[1]?.[2]).toMatchObject({
      access: "private",
      ifMatch: "etag-2",
      token: "test-token",
    });
    expect(JSON.parse(blob.put.mock.calls[1]?.[1] as string)).toEqual({
      existing,
      concurrent,
      updated: update,
    });
  });

  it("treats an ambiguous failed write as committed when the reread contains the update", async () => {
    const update = locator("2026-07-27T08:00:00.000Z");
    const writeError = new Error("connection reset after upload");
    blob.get
      .mockResolvedValueOnce(snapshot({}, "etag-before"))
      .mockResolvedValueOnce(snapshot({ updated: update }, "etag-after"));
    blob.put.mockRejectedValueOnce(writeError);

    await expect(
      mergePositions([{ bookId: "updated", locator: update }]),
    ).resolves.toEqual({
      positions: { updated: update },
      accepted: 1,
      stale: 0,
      attempts: 1,
    });
    expect(blob.put).toHaveBeenCalledTimes(1);
  });

  it("does not turn a transient initial read failure into an empty overwrite", async () => {
    const readError = new Error("temporary Blob read failure");
    blob.get.mockRejectedValueOnce(readError);

    await expect(
      mergePositions([{
        bookId: "updated",
        locator: locator("2026-07-27T08:00:00.000Z"),
      }]),
    ).rejects.toBe(readError);
    expect(blob.put).not.toHaveBeenCalled();
  });

  it("preserves the original write error if its verification reread also fails", async () => {
    const writeError = new Error("write failed");
    const verifyError = new Error("verification read failed");
    blob.get
      .mockResolvedValueOnce(snapshot({}, "etag-before"))
      .mockRejectedValueOnce(verifyError);
    blob.put.mockRejectedValueOnce(writeError);

    await expect(
      mergePositions([{
        bookId: "updated",
        locator: locator("2026-07-27T08:00:00.000Z"),
      }]),
    ).rejects.toBe(writeError);
    expect(blob.put).toHaveBeenCalledTimes(1);
  });

  it("surfaces malformed stored positions instead of silently discarding them", async () => {
    blob.get.mockResolvedValueOnce(snapshot(
      {
        broken: {
          ...locator("2026-07-27T08:00:00.000Z"),
          fraction: 2,
        },
      } as unknown as Record<string, Locator>,
      "etag-bad",
    ));

    await expect(readPositions()).rejects.toThrow(
      "positions.json contains an invalid locator for broken",
    );
    expect(blob.put).not.toHaveBeenCalled();
  });
});

describe("strongEtag", () => {
  it("strips the weak validator marker Blob reads report", async () => {
    const { strongEtag } = await import("../lib/library");
    expect(strongEtag('W/"4a0c68609d68925be19d271f74dd9761"')).toBe('"4a0c68609d68925be19d271f74dd9761"');
  });

  it("passes an already-strong tag through unchanged", async () => {
    const { strongEtag } = await import("../lib/library");
    expect(strongEtag('"abc123"')).toBe('"abc123"');
  });
});
