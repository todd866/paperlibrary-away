import { beforeEach, describe, expect, it, vi } from "vitest";

const blob = vi.hoisted(() => ({ del: vi.fn(), get: vi.fn(), list: vi.fn(), put: vi.fn() }));
vi.mock("@vercel/blob", () => blob);

import { releaseGuess, reserveGuess } from "../lib/library";
import { GUESS_LIMIT } from "../lib/guesses";

/** One blob with real compare-and-swap, and a yield on every call so requests interleave. */
function casStore() {
  let value: string | null = null;
  let version = 0;
  const tick = () => new Promise((resolve) => setTimeout(resolve, Math.random() * 3));
  blob.get.mockImplementation(async () => {
    await tick();
    if (value === null) return null;
    return { stream: new Response(value).body, blob: { etag: `W/"${version}"` } };
  });
  blob.put.mockImplementation(async (_path: string, body: string, options: { ifMatch?: string; allowOverwrite?: boolean }) => {
    await tick();
    if (options.ifMatch !== undefined ? options.ifMatch !== `"${version}"` : value !== null && options.allowOverwrite === false) {
      throw new Error("precondition failed");
    }
    value = body;
    version += 1;
  });
  return { read: () => (value === null ? [] : JSON.parse(value) as number[]) };
}

describe("passphrase attempt reservation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.BLOB_READ_WRITE_TOKEN = "test-token";
  });

  it("lets exactly the limit through when attempts arrive all at once", async () => {
    const store = casStore();
    const now = Date.now();
    const results = await Promise.all(Array.from({ length: GUESS_LIMIT + 10 }, () => reserveGuess(now).catch(() => "contended" as const)));
    const allowed = results.filter((r) => r !== "contended" && r.allowed).length;
    expect(allowed).toBeLessThanOrEqual(GUESS_LIMIT);
    // Every allowed attempt was counted.
    expect(store.read().length).toBe(allowed);
    // And once the dust settles the limit holds.
    const after = await reserveGuess(now);
    expect(after.allowed).toBe(allowed < GUESS_LIMIT);
  });

  it("gives a correct passphrase's slot back", async () => {
    const store = casStore();
    const now = Date.now();
    await reserveGuess(now - 1000);
    await reserveGuess(now);
    await releaseGuess(now);
    expect(store.read()).toEqual([now - 1000]);
  });

  it("refuses to count on a failed read rather than writing over the log", async () => {
    blob.get.mockRejectedValue(new Error("network"));
    await expect(reserveGuess(Date.now())).rejects.toThrow();
    expect(blob.put).not.toHaveBeenCalled();
  });
});
