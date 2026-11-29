/* Offline worker for Away. Named routes only; every network and body read is bounded. */
const SHELL = "away-shell-v6";
const SHELL_INDEX = "away-shell-index-v1";
const SHELL_MARKER = "/__away-active-shell__";
const STAGING = `away-shell-staging-${Date.now()}-${Math.random().toString(36).slice(2)}`;
const BOOKS = "away-books-v5";
const SHELL_URLS = ["/", "/manifest.webmanifest"];
const DEFAULT_TIMEOUTS = { header: 5000, body: 15000, cache: 5000 };
const TIMEOUTS = self.__AWAY_TIMEOUTS ?? DEFAULT_TIMEOUTS;
const DIAGNOSTICS_DB = "away-diagnostics-v1";
const DIAGNOSTICS_STORE = "incidents";
const MAX_INCIDENTS = 100;
const MAX_BODY_BYTES = 128 * 1024 * 1024;
const pendingIncidents = new Set();
const SHELL_PREP_TIMEOUT = 30000;
let shellPromotion = Promise.resolve();

function timeout(name) {
  return Number.isFinite(TIMEOUTS[name]) ? Math.max(1, TIMEOUTS[name]) : DEFAULT_TIMEOUTS[name];
}
function transient(status) {
  return status >= 500 || status === 408 || status === 429;
}
function enqueueShellPromotion(task) {
  const next = shellPromotion.then(task);
  shellPromotion = next.catch(() => {});
  return next;
}
function withTimeout(promise, ms, message) {
  let timer;
  const expiry = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); });
  return Promise.race([promise, expiry]).finally(() => clearTimeout(timer));
}
function incidentDetails(error) {
  const text = error instanceof Error ? error.message : String(error ?? "unknown");
  if (/abort|timeout|timed out/i.test(text)) return "timeout";
  if (/body|stream|read/i.test(text)) return "body";
  return "network";
}
function openDiagnostics() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DIAGNOSTICS_DB, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(DIAGNOSTICS_STORE, { keyPath: "id", autoIncrement: true });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}
async function recordIncident(route, phase, error, status) {
  return withTimeout(persistIncident(route, phase, error, status), 1000, "diagnostic write timed out").catch(() => {});
}
async function persistIncident(route, phase, error, status) {
  try {
    const db = await openDiagnostics();
    const entry = { at: new Date().toISOString(), route, phase, kind: incidentDetails(error), ...(Number.isInteger(status) ? { status } : {}) };
    await new Promise((resolve, reject) => {
      const transaction = db.transaction(DIAGNOSTICS_STORE, "readwrite");
      const store = transaction.objectStore(DIAGNOSTICS_STORE);
      store.add(entry);
      const all = store.getAllKeys();
      all.onsuccess = () => { for (const key of all.result.slice(0, Math.max(0, all.result.length - MAX_INCIDENTS))) store.delete(key); };
      transaction.oncomplete = resolve;
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
    db.close();
  } catch { /* Diagnostics never changes whether an offline response is served. */ }
}
function trackIncident(route, phase, error, status) {
  if (pendingIncidents.size >= 32) return Promise.resolve();
  const promise = recordIncident(route, phase, error, status);
  pendingIncidents.add(promise);
  promise.finally(() => pendingIncidents.delete(promise));
  return promise;
}
async function remember(cacheName, request, response, route = "cache") {
  try {
    await withTimeout((async () => (typeof cacheName === "string" ? await caches.open(cacheName) : cacheName).put(request, response))(), timeout("cache"), "cache write timed out");
    return true;
  } catch (error) {
    trackIncident(route, "cache", error);
    return false;
  }
}
async function cacheKeys(cache) {
  return withTimeout(cache.keys(), timeout("cache"), "cache listing timed out");
}
async function shellCache() {
  const name = await activeShellName();
  return await withTimeout(caches.open(name), timeout("cache"), "cache open timed out");
}
async function activeShellName() {
  try {
    const index = await withTimeout(caches.open(SHELL_INDEX), timeout("cache"), "cache open timed out");
    const marker = await withTimeout(index.match(SHELL_MARKER), timeout("cache"), "cache read timed out");
    const name = marker && await withTimeout(marker.text(), timeout("cache"), "cache read timed out");
    if (name && /^away-shell-staging-[a-z0-9-]+$/.test(name)) {
      return name;
    }
  } catch { /* Use the legacy shell cache until a staged install is published. */ }
  return SHELL;
}
async function shellRemember(request, response, route) {
  try { return await remember(await shellCache(), request, response, route); }
  catch (error) { trackIncident(route, "cache", error); return false; }
}
async function shellMatch(request) {
  try { return await withTimeout((await shellCache()).match(request), timeout("cache"), "cache read timed out"); }
  catch { return undefined; }
}
async function readBody(response) {
  if (!response.body) {
    const bytes = new Uint8Array(await withTimeout(response.arrayBuffer(), timeout("body"), "response body timed out"));
    if (bytes.byteLength > MAX_BODY_BYTES) throw new Error("response body too large");
    return bytes;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const next = await withTimeout(reader.read(), timeout("body"), "response body timed out");
      if (next.done) break;
      const chunk = next.value ?? new Uint8Array();
      total += chunk.byteLength;
      if (total > MAX_BODY_BYTES) throw new Error("response body too large");
      chunks.push(chunk);
    }
  } finally { try { reader.releaseLock(); } catch { /* already released */ } }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}
async function fetchComplete(request) {
  const controller = new AbortController();
  const response = await withTimeout(fetch(request, { signal: controller.signal }), timeout("header"), "response headers timed out")
    .catch((error) => { controller.abort(); throw error; });
  let bytes;
  // readBody bounds each chunk, so a stalled body still fails fast. Bounding the whole read as
  // well made the limit a deadline: a large book on a slow link, or eight books prefetched at
  // once, could never finish downloading however steadily the bytes arrived.
  try { bytes = await readBody(response); }
  catch (error) { controller.abort(); throw error; }
  if ([204, 205, 304].includes(response.status)) return new Response(null, { status: response.status, statusText: response.statusText, headers: response.headers });
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  headers.delete("transfer-encoding");
  return new Response(bytes, { status: response.status, statusText: response.statusText, headers });
}
async function installShell() {
  await enqueueShellPromotion(async () => {
    const cache = await withTimeout(caches.open(STAGING), timeout("cache"), "cache open timed out");
    const response = await fetchComplete(new Request("/", { cache: "reload" }));
    if (!response.ok) throw new Error(`Could not precache Away shell: ${response.status}`);
    await withTimeout(populateShell(cache, response), SHELL_PREP_TIMEOUT, "shell preparation timed out");
    await publishShell(STAGING);
  });
}
async function shellDigest(html) {
  try {
    const bytes = new TextEncoder().encode(html);
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  } catch {
    return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  }
}
async function populateShell(cache, response) {
  const html = await response.clone().text();
  const staticUrls = [...html.matchAll(/\b(?:src|href)=["']([^"'#]+)["']/g)].map((match) => new URL(match[1], self.location.origin))
    .filter((url) => url.origin === self.location.origin && url.pathname.startsWith("/_next/static/")).map((url) => url.href);
  for (const url of [...new Set([...SHELL_URLS.slice(1), ...staticUrls])]) {
    const asset = await fetchComplete(new Request(url));
    if (!asset.ok) throw new Error(`Could not precache Away asset: ${asset.status}`);
    await withTimeout(cache.put(url, asset), timeout("cache"), "cache write timed out");
  }
  await withTimeout(cache.put("/", response), timeout("cache"), "cache write timed out");
}
async function publishShell(name) {
  // The saved shelf belongs to the library, not a particular HTML build. Keep it across
  // shell promotion so an interrupted shelf refresh cannot hide already downloaded books.
  const shelf = await shellMatch("/api/books");
  if (shelf) await remember(name, "/api/books", shelf, "shelf");
  const index = await withTimeout(caches.open(SHELL_INDEX), timeout("cache"), "cache open timed out");
  await withTimeout(index.put(SHELL_MARKER, new Response(name)), timeout("cache"), "cache marker write timed out");
}
self.addEventListener("install", (event) => {
  event.waitUntil(installShell().then(() => self.skipWaiting()).catch(async (error) => { await trackIncident("shell", "install", error); throw error; }));
});
self.addEventListener("activate", (event) => {
  event.waitUntil(withTimeout(caches.keys(), timeout("cache"), "cache listing timed out").then(async (names) => {
    let active;
    try {
      const index = await withTimeout(caches.open(SHELL_INDEX), timeout("cache"), "cache open timed out");
      const marker = await withTimeout(index.match(SHELL_MARKER), timeout("cache"), "cache read timed out");
      active = marker && await withTimeout(marker.text(), timeout("cache"), "cache read timed out");
    } catch { /* retain all caches if the marker cannot be read */ }
    if (!active) return;
    const staged = names.filter((name) => name.startsWith("away-shell-staging-") && name !== active).sort();
    const stale = staged.slice(0, Math.max(0, staged.length - 1));
    await withTimeout(Promise.all(stale.map((name) => caches.delete(name))), timeout("cache"), "cache prune timed out");
  }).then(() => self.clients.claim()));
});
// Store-then-prune of one book runs one at a time. Two versions downloading together (a stale
// shelf prefetch and a fresh open) could otherwise each store, then each delete the other.
const bookLocks = new Map();
function withBookLock(pathname, task) {
  const next = (bookLocks.get(pathname) ?? Promise.resolve()).then(task, task);
  const settled = next.catch(() => {});
  bookLocks.set(pathname, settled);
  settled.then(() => { if (bookLocks.get(pathname) === settled) bookLocks.delete(pathname); });
  return next;
}
async function book(request) {
  let cache;
  try { cache = await withTimeout(caches.open(BOOKS), timeout("cache"), "cache open timed out"); } catch (error) { trackIncident("book", "cache-open", error); }
  let hit;
  try { hit = cache && await withTimeout(cache.match(request), timeout("cache"), "cache read timed out"); } catch (error) { trackIncident("book", "cache-read", error); }
  if (hit) return hit;
  const url = new URL(request.url);
  let fallback;
  if (cache && url.search) {
    try {
      // WebKit can return an empty key listing while a just-written cache is still settling;
      // ignoreSearch asks the cache for any complete version directly and covers that race.
      fallback = await withTimeout(cache.match(request, { ignoreSearch: true }), timeout("cache"), "cache read timed out");
      if (!fallback) fallback = await withTimeout(cache.match(new Request(`${url.origin}${url.pathname}`), { ignoreSearch: true }), timeout("cache"), "cache read timed out");
      if (!fallback) {
        const keys = await cacheKeys(cache);
        const previous = keys.reverse().find((key) => new URL(key.url).pathname === url.pathname);
        fallback = previous ? await withTimeout(cache.match(previous), timeout("cache"), "cache read timed out") : undefined;
      }
    } catch (error) { trackIncident("book", "cache-read", error); }
  }
  try {
    const response = await fetchComplete(request);
    if (response.ok) {
      await withBookLock(url.pathname, async () => {
        const stored = cache && await remember(BOOKS, request, response.clone(), "book");
        if (stored && url.search) {
          try {
            const keys = await cacheKeys(cache);
            await withTimeout(Promise.all(keys.map((key) => { const cachedUrl = new URL(key.url); return cachedUrl.pathname === url.pathname && cachedUrl.href !== url.href ? cache.delete(key) : false; })), timeout("cache"), "cache prune timed out");
          } catch (error) { trackIncident("book", "cache-prune", error); }
        }
      });
      return response;
    }
    if (transient(response.status)) trackIncident("book", "http", null, response.status);
    if (transient(response.status)) return fallback ?? response;
    return response;
  } catch (error) {
    trackIncident("book", "network", error);
    if (fallback) return fallback;
    throw error;
  }
}
async function fresh(request, cacheable) {
  try {
    const response = await fetchComplete(request);
    if (response.ok && cacheable) await shellRemember(request, response.clone(), "shelf");
    else if (cacheable && transient(response.status)) { trackIncident("shelf", "http", null, response.status); return (await shellMatch(request)) ?? response; }
    return response;
  } catch (error) {
    trackIncident(cacheable ? "shelf" : "position", "network", error);
    return (await shellMatch(request)) ?? new Response('{"error":"offline"}', { headers: { "content-type": "application/json" }, status: 503 });
  }
}
async function shell(request, cacheFirst = false) {
  if (cacheFirst) {
    const hit = await shellMatch(request);
    if (hit) return hit;
  }
  let networkResponse;
  try {
    const response = await fetchComplete(request);
    networkResponse = response;
    if (response.ok && new URL(request.url).pathname === "/") {
      const html = await response.clone().text();
      const name = `away-shell-staging-${await shellDigest(html)}`;
      if (name !== await activeShellName()) {
        const staged = await withTimeout(caches.open(name), timeout("cache"), "cache open timed out");
        await enqueueShellPromotion(() => withTimeout(populateShell(staged, response.clone()), SHELL_PREP_TIMEOUT, "shell preparation timed out").then(() => publishShell(name)));
      }
    } else if (response.ok) await shellRemember(request, response.clone(), "shell");
    else if (transient(response.status)) { trackIncident("shell", "http", null, response.status); return (await shellMatch(request)) ?? response; }
    return response;
  } catch (error) {
    trackIncident("shell", "network", error);
    const hit = await shellMatch(request);
    if (hit) return hit;
    if (new URL(request.url).pathname === "/") return (await shellMatch("/")) ?? networkResponse;
    if (networkResponse) return networkResponse;
    throw error;
  }
}
async function diagnostics() {
  try {
    const db = await withTimeout(openDiagnostics(), 1000, "diagnostic open timed out");
    const rows = await withTimeout(new Promise((resolve, reject) => { const request = db.transaction(DIAGNOSTICS_STORE).objectStore(DIAGNOSTICS_STORE).getAll(); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); }), 1000, "diagnostic read timed out");
    db.close();
    return rows;
  } catch { return []; }
}
self.addEventListener("message", (event) => {
  if (event.data?.type !== "GET_AWAY_DIAGNOSTICS") return;
  event.waitUntil(diagnostics().then((rows) => event.ports[0]?.postMessage(rows)));
});
self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  let url;
  try { url = new URL(request.url); } catch { return; }
  if (url.origin !== self.location.origin) return;
  let responsePromise;
  // Notes and their pictures are versioned or content-named like books, so they share its cache.
  if (url.pathname.startsWith("/api/book/") || url.pathname.startsWith("/api/notes/")) responsePromise = book(request);
  else if (url.pathname === "/api/books" || url.pathname === "/api/position") responsePromise = fresh(request, url.pathname === "/api/books");
  else if (url.pathname === "/" || url.pathname === "/manifest.webmanifest" || url.pathname.startsWith("/_next/static/") || url.pathname.startsWith("/icon-")) responsePromise = shell(request, url.pathname !== "/");
  if (responsePromise) {
    event.respondWith(responsePromise);
    event.waitUntil(responsePromise.then(() => Promise.allSettled([...pendingIncidents]), () => Promise.allSettled([...pendingIncidents])));
  }
});
