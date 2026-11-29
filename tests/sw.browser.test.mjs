import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import test from "node:test";
let chromium;
let webkit;
try {
  ({ chromium, webkit } = await import(process.env.PLAYWRIGHT_MODULE ?? "playwright"));
} catch {
  ({ chromium, webkit } = await import("/Users/you/Projects/guns-only/web/smoke/node_modules/playwright/index.mjs"));
}
const browserType = process.env.OFFLINE_BROWSER === "webkit" ? webkit : chromium;

const workerSource = await readFile(new URL("../public/sw.js", import.meta.url), "utf8");

function fixtureServer() {
  let mode = "ok";
  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://localhost");
    if (url.pathname === "/set-mode") {
      mode = url.searchParams.get("mode") ?? "ok";
      response.writeHead(204).end();
      return;
    }
    if (url.pathname === "/sw.js") {
      // Keep this test quick while exercising the same production worker source.
      const source = workerSource.replace("const DEFAULT_TIMEOUTS = { header: 5000, body: 15000, cache: 5000 };", "const DEFAULT_TIMEOUTS = { header: 300, body: 300, cache: 1000 };");
      response.writeHead(200, { "content-type": "application/javascript", "cache-control": "no-store" }).end(source);
      return;
    }
    if (url.pathname === "/manifest.webmanifest") {
      if (mode === "fail-install") {
        response.writeHead(503).end("unavailable");
        return;
      }
      response.writeHead(200, { "content-type": "application/manifest+json" }).end("{}");
      return;
    }
    if (url.pathname === "/_next/static/app.js") {
      response.writeHead(200, { "content-type": "application/javascript" }).end("self.__away_fixture = true;");
      return;
    }
    if (url.pathname === "/_next/static/app-v2.js") {
      if (mode === "fail-chunk") {
        response.writeHead(503).end("chunk unavailable");
        return;
      }
      response.writeHead(200, { "content-type": "application/javascript" }).end("self.__away_fixture = 2;");
      return;
    }
    if (url.pathname === "/api/books") {
      if (mode === "offline") { request.socket.destroy(); return; }
      response.writeHead(200, { "content-type": "application/json" }).end('{"books":[{"id":"red"}]}');
      return;
    }
    if (url.pathname === "/api/book/red") {
      if (mode === "offline") {
        request.socket.destroy();
        return;
      }
      if (mode === "stall-header") return;
      if (mode === "stall-body") {
        response.writeHead(200, { "content-type": "application/epub+zip" });
        response.write("partial");
        return;
      }
      if (mode === "503") {
        response.writeHead(503, { "content-type": "text/plain" }).end("server unavailable");
        return;
      }
      if (mode === "401") {
        response.writeHead(401, { "content-type": "text/plain" }).end("unauthorized");
        return;
      }
      response.writeHead(200, { "content-type": "application/epub+zip" }).end("fresh");
      return;
    }
    const script = mode === "fail-chunk" || mode === "new-shell" ? "app-v2.js" : "app.js";
    response.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><title>Away fixture</title><script src="/_next/static/${script}"></script>`);
  });
  return { server, setMode: async (port, next) => { await fetch(`http://127.0.0.1:${port}/set-mode?mode=${next}`); } };
}

async function diagnostics(page) {
  return page.evaluate(() => new Promise((resolve) => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => resolve([]), 1000);
    channel.port1.onmessage = (event) => { clearTimeout(timer); resolve(event.data); };
    navigator.serviceWorker.controller?.postMessage({ type: "GET_AWAY_DIAGNOSTICS" }, [channel.port2]);
  }));
}

test("real Chromium worker handles flaky and offline books and persists diagnostics", async (t) => {
  const fixture = fixtureServer();
  const profile = await mkdtemp(join(tmpdir(), "away-sw-browser-"));
  const address = await new Promise((resolve) => fixture.server.listen(0, "127.0.0.1", () => resolve(fixture.server.address())));
  const port = address.port;
  const origin = `http://127.0.0.1:${port}`;
  let browser;
  let context;
  try {
    if (process.env.OFFLINE_BROWSER === "webkit") {
      browser = await browserType.launch({ headless: true });
      context = await browser.newContext();
      console.warn("WebKit Cache Storage persistence is not tested here; this engine uses a nonpersistent context because the host's persistent profile drops cache entries.");
    } else {
      context = await browserType.launchPersistentContext(profile, { headless: true, channel: "chromium" });
    }
    let page = await context.newPage();
    await page.goto(origin);
    await page.evaluate(async () => { await navigator.serviceWorker.register("/sw.js?test=1"); await navigator.serviceWorker.ready; });
    await page.reload();
    assert.equal(await page.evaluate(() => fetch("/api/book/red?v=old").then((response) => response.text())), "fresh");

    assert.equal(await page.evaluate(() => fetch("/api/books").then(response => response.text())), '{"books":[{"id":"red"}]}');
    await fixture.setMode(port, "stall-header");
    assert.equal(await page.evaluate(() => fetch("/api/book/red?v=new").then((response) => response.text())), "fresh");
    await fixture.setMode(port, "stall-body");
    assert.equal(await page.evaluate(() => fetch("/api/book/red?v=new").then((response) => response.text())), "fresh");
    await fixture.setMode(port, "503");
    assert.equal(await page.evaluate(() => fetch("/api/book/red?v=new").then((response) => response.text())), "fresh");
    await fixture.setMode(port, "401");
    assert.equal(await page.evaluate(() => fetch("/api/book/red?v=new").then((response) => response.status)), 401);
    await fixture.setMode(port, "offline");
    assert.equal(await page.evaluate(() => fetch("/api/book/red?v=new").then((response) => response.text())), "fresh");
    if (process.env.OFFLINE_BROWSER === "webkit") {
      // This host's WebKit bypasses service workers when context.setOffline(true) is used.
      // Keep the browser online and use server-side socket loss for the worker failure path.
      await fixture.setMode(port, "offline");
      assert.equal(await page.evaluate(() => fetch("/api/book/red?v=new").then((response) => response.text())), "fresh");
    } else {
      await context.setOffline(true);
      assert.equal(await page.evaluate(() => fetch("/api/book/red?v=new").then((response) => response.text())), "fresh");
      assert.equal(await page.evaluate(() => fetch("/_next/static/app.js").then((response) => response.text())), "self.__away_fixture = true;");
      await context.setOffline(false);
    }

    await fixture.setMode(port, "fail-install");
    const failedInstall = await page.evaluate(async () => {
      const before = navigator.serviceWorker.controller?.scriptURL ?? null;
      const registration = await navigator.serviceWorker.register(`/sw.js?failed-install=${Date.now()}`);
      const installing = registration.installing;
      if (installing) {
        await new Promise((resolve) => installing.addEventListener("statechange", () => {
          if (["redundant", "activated"].includes(installing.state)) resolve();
        }));
      }
      return { state: installing?.state ?? null, before, after: navigator.serviceWorker.controller?.scriptURL ?? null };
    });
    assert.equal(failedInstall.state, "redundant");
    assert.equal(failedInstall.after, failedInstall.before);
    await fixture.setMode(port, "ok");
    assert.equal(await page.evaluate(() => fetch("/").then((response) => response.ok)), true);
    await fixture.setMode(port, "fail-chunk");
    assert.equal(await page.reload().then(() => page.evaluate(() => document.querySelector("script")?.getAttribute("src"))), "/_next/static/app.js");
    await fixture.setMode(port, "offline");
    assert.equal(await page.evaluate(() => fetch("/_next/static/app.js").then((response) => response.text())), "self.__away_fixture = true;");

    await fixture.setMode(port, "new-shell");
    await page.reload();
    assert.equal(await page.evaluate(() => document.querySelector("script")?.getAttribute("src")), "/_next/static/app-v2.js");
    await fixture.setMode(port, "offline");
    assert.equal(await page.evaluate(() => fetch("/api/books").then(response => response.text())), '{"books":[{"id":"red"}]}', 'promoting the shell must retain the saved shelf');

    const beforeRestart = await diagnostics(page);
    assert.ok(beforeRestart.some((entry) => entry.phase === "install"));
    assert.ok(beforeRestart.some((entry) => entry.phase === "network" && entry.kind === "timeout"));
    if (process.env.OFFLINE_BROWSER === "webkit") {
      assert.ok(beforeRestart.some((entry) => entry.route === "book"));
    } else {
      await context.close();
      context = await browserType.launchPersistentContext(profile, { headless: true, channel: "chromium" });
      page = await context.newPage();
      await page.goto(origin);
      await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
      const afterRestart = await diagnostics(page);
      assert.ok(afterRestart.length >= beforeRestart.length);
      assert.ok(afterRestart.some((entry) => entry.route === "book" && entry.phase === "network"));
    }
  } finally {
    await context?.close().catch(() => {});
    await browser?.close().catch(() => {});
    await new Promise((resolve) => fixture.server.close(resolve));
    await rm(profile, { recursive: true, force: true });
  }
});
