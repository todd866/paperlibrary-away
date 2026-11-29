import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const source = await readFile(new URL("../public/sw.js", import.meta.url), "utf8");

function worker({ fetchImpl, cachePut } = {}) {
  const handlers = {};
  const cacheEntries = new Map();
  const cache = {
    match: async (request) => cacheEntries.get(new URL(request.url).href),
    keys: async () => [...cacheEntries.keys()].map((url) => new Request(url)),
    put: async (request, response) => {
      if (cachePut) await cachePut();
      cacheEntries.set(new URL(request.url).href, response);
    },
    delete: async (request) => cacheEntries.delete(new URL(request.url).href),
  };
  const context = vm.createContext({
    self: {
      __AWAY_TIMEOUTS: { header: 15, body: 15, cache: 15 },
      location: { origin: "https://away.test" },
      addEventListener: (name, handler) => { handlers[name] = handler; },
      skipWaiting: async () => {},
      clients: { claim: async () => {} },
    },
    caches: { open: async () => cache, match: cache.match, keys: async () => ["away-books-v5"], delete: async () => true },
    fetch: fetchImpl ?? (() => Promise.reject(new Error("offline"))),
    indexedDB: undefined,
    Request,
    Response,
    Headers,
    URL,
    AbortController,
    Promise,
    Uint8Array,
    ArrayBuffer,
    ReadableStream,
    TextEncoder,
    setTimeout,
    clearTimeout,
    Date,
    Error,
    console,
  });
  vm.runInContext(source, context);
  return {
    seed: async (url, body) => cacheEntries.set(new URL(url).href, new Response(body)),
    request: async (url) => {
      let result;
      handlers.fetch({
        request: new Request(url),
        respondWith: (promise) => { result = promise; },
        waitUntil: () => {},
      });
      return result;
    },
  };
}

test("a stalled header serves the previous downloaded book", async () => {
  const sw = worker({ fetchImpl: () => new Promise(() => {}) });
  await sw.seed("https://away.test/api/book/red?v=old", "saved");
  const response = await sw.request("https://away.test/api/book/red?v=new");
  assert.equal(await response.text(), "saved");
});

test("a stalled body serves the previous downloaded book", async () => {
  const sw = worker({ fetchImpl: async () => new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode("partial")); } })) });
  await sw.seed("https://away.test/api/book/red?v=old", "saved");
  const response = await sw.request("https://away.test/api/book/red?v=new");
  assert.equal(await response.text(), "saved");
});

test("a server error and a rejected connection serve the previous book", async () => {
  const cases = [
    async () => new Response("server", { status: 503 }),
    async () => { throw new TypeError("Failed to fetch"); },
  ];
  for (const fetchImpl of cases) {
    const sw = worker({ fetchImpl });
    await sw.seed("https://away.test/api/book/red?v=old", "saved");
    const response = await sw.request("https://away.test/api/book/red?v=new");
    assert.equal(await response.text(), "saved");
  }
});

test("a cache write failure does not break a valid online book", async () => {
  const sw = worker({ fetchImpl: async () => new Response("fresh"), cachePut: async () => { throw new Error("quota"); } });
  const response = await sw.request("https://away.test/api/book/red?v=new");
  assert.equal(await response.text(), "fresh");
});

test("a slow but steady book finishes even when the whole download outlasts the body timeout", async () => {
  // Ten chunks, 8ms apart: each well inside the 15ms per-chunk bound, ~80ms in all.
  const sw = worker({ fetchImpl: async () => new Response(new ReadableStream({
    async start(controller) {
      for (let i = 0; i < 10; i++) {
        await new Promise((resolve) => setTimeout(resolve, 8));
        controller.enqueue(new TextEncoder().encode(String(i)));
      }
      controller.close();
    },
  })) });
  await sw.seed("https://away.test/api/book/red?v=old", "saved");
  const response = await sw.request("https://away.test/api/book/red?v=new");
  assert.equal(await response.text(), "0123456789");
});
