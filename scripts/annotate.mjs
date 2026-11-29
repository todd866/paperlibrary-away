#!/usr/bin/env node
/**
 * Margin notes for nonfiction: the people, places, units and projects a book names but never
 * shows you, each with a picture and a few grounded sentences, tappable in the reader.
 *
 * Works on the exact EPUB the phone has (downloaded from the private store), so a note's spine
 * index means the same chapter on both ends. Stages, each cached under the state directory so a
 * crash or a quota wall resumes where it stopped:
 *
 *   1. chapters  spine index -> plain text
 *   2. pick      a model chooses what in each chapter deserves a note, as a verbatim anchor
 *   3. resolve   each pick against Wikipedia (summary + lead image); unresolvable picks drop
 *   4. write     a model writes the note from the Wikipedia extract and the book's own sentence
 *   5. bundle    anchors re-verified verbatim against the chapter; images shrunk; notes.json
 *   6. publish   notes/<id>.json and notes/<id>/<image> to the private blob store
 *
 *   node scripts/annotate.mjs <bookId> [--stage pick|...|publish] [--workers 3] [--limit N]
 */
import { createHash } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, posix } from "node:path";
import { promisify } from "node:util";
import JSZip from "jszip";
import { locatorMap } from "./locator-map.mjs";
import { get, put } from "@vercel/blob";

const run = promisify(execFile);
const args = process.argv.slice(2);
const bookId = args.find((a) => !a.startsWith("--"));
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const ONLY_STAGE = opt("stage", null);
const WORKERS = Number(opt("workers", 3));
const LIMIT = Number(opt("limit", Infinity));
const EFFORT = opt("effort", "low");
const token = process.env.BLOB_READ_WRITE_TOKEN;
if (!bookId || !/^[a-f0-9]{12}$/.test(bookId)) {
  console.error("usage: annotate.mjs <12-hex bookId> [--stage ...] [--workers N] [--limit N]");
  process.exit(2);
}
if (!token) {
  console.error("BLOB_READ_WRITE_TOKEN is not set (source .env.local).");
  process.exit(1);
}

const STATE = join(homedir(), ".local/state/away-annotations", bookId);
const WIKI_VERSION = 2;         // bump to refetch cached articles after changing what is kept
const WINDOW = 45_000;          // characters of chapter per pick call
const MIN_CHAPTER = 1_500;
const BACK_MATTER = /^(notes|index|bibliography|sources|acknowledg|copyright|about the author|also by|praise|contents)\b|[_\-/](notes?|index|bib|ack|ind|bm\d*)[_\-.\d]/i;      // front matter, copyright pages and the like get no notes
const UA = "Away-annotations/1.0 (personal offline reader; you@example.com)";

const log = (...parts) => console.log(new Date().toISOString().slice(11, 19), ...parts);
const slug = (s) => createHash("sha1").update(s).digest("hex").slice(0, 16);
const norm = (s) => s.replace(/[‘’]/g, "'").replace(/[“”]/g, '"')
  .replace(/[–—]/g, "-").replace(/\s+/g, " ").trim();

async function writeJson(path, value) {
  await mkdir(join(path, ".."), { recursive: true });
  const temp = `${path}.tmp-${process.pid}`;
  await writeFile(temp, JSON.stringify(value, null, 2));
  await rename(temp, path);
}
const readJson = async (path, fallback = null) => {
  try { return JSON.parse(await readFile(path, "utf8")); } catch { return fallback; }
};

async function pool(items, worker) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(WORKERS, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++];
      // A 429 is the shared Codex allowance asking us to slow down, not a bad item: wait and
      // retry the same window rather than racing through the rest as failures.
      for (let attempt = 1; ; attempt += 1) {
        try { await worker(item); break; } catch (e) {
          if (!e.rateLimited || attempt >= 8) { log("fail", e.message.slice(0, 200)); break; }
          log(`rate limited; waiting ${attempt * 5} min`);
          await new Promise((r) => setTimeout(r, attempt * 5 * 60_000));
        }
      }
    }
  }));
}

// ---- 1. chapters ----------------------------------------------------------------------------

function htmlToText(html) {
  return norm(html
    .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>|<\/(p|div|h\d|li|blockquote|tr)>/gi, " ")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&apos;|&#39;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d))));
}

async function chapters() {
  const path = join(STATE, "chapters.json");
  const cached = await readJson(path);
  if (cached) return cached;
  const result = await get(`books/${bookId}.epub`, { access: "private", token, useCache: false });
  if (!result) throw new Error(`books/${bookId}.epub is not in the store`);
  const zip = await JSZip.loadAsync(await new Response(result.stream).arrayBuffer());
  const container = await zip.file("META-INF/container.xml").async("string");
  const opfPath = /full-path="([^"]+)"/.exec(container)[1];
  const opf = await zip.file(opfPath).async("string");
  const base = posix.dirname(opfPath);
  const hrefById = new Map();
  for (const item of opf.match(/<item\b[^>]*>/g) ?? []) {
    const id = /\bid="([^"]+)"/.exec(item)?.[1];
    const href = /\bhref="([^"]+)"/.exec(item)?.[1];
    if (id && href) hrefById.set(id, decodeURIComponent(href));
  }
  const out = [];
  let spine = 0;
  for (const ref of opf.match(/<itemref\b[^>]*>/g) ?? []) {
    const href = hrefById.get(/\bidref="([^"]+)"/.exec(ref)?.[1]);
    const file = href && zip.file(base === "." ? href : `${base}/${href}`);
    const text = file ? htmlToText(await file.async("string")) : "";
    out.push({ spine, href, text });
    spine += 1;
  }
  const title = /<dc:title[^>]*>([^<]+)</.exec(opf)?.[1] ?? "";
  const author = /<dc:creator[^>]*>([^<]+)</.exec(opf)?.[1] ?? "";
  const value = { title, author, chapters: out };
  await writeJson(path, value);
  return value;
}

// ---- model --------------------------------------------------------------------------------

async function codex(prompt) {
  const isolated = await mkdtemp(join(tmpdir(), "away-annotate-"));
  const outPath = join(isolated, "result.txt");
  try {
    await new Promise((resolve, reject) => {
      const child = spawn("codex", ["exec", "--output-last-message", outPath, "--sandbox", "read-only",
        "--skip-git-repo-check", "--ephemeral", "--ignore-user-config", "--ignore-rules",
        // Choosing names and paraphrasing a supplied article need little reasoning; the default
        // effort cost ~0.12% of the weekly Codex allowance per call.
        "-c", `model_reasoning_effort="${EFFORT}"`, "-C", isolated, "-"],
      { cwd: isolated, stdio: ["pipe", "ignore", "pipe"] });
      let stderr = "";
      let limited = false;
      child.stderr.on("data", (d) => {
        if (/\b429\b|Too Many Requests|usage limit/i.test(String(d))) limited = true;
        stderr = (stderr + d).slice(-400);
      });
      const timer = setTimeout(() => child.kill("SIGTERM"), 15 * 60_000);
      child.on("close", (code) => {
        clearTimeout(timer);
        if (existsSync(outPath)) resolve();
        else reject(Object.assign(new Error(limited ? "codex rate limited (429)" : `codex ${code}: ${stderr}`), { rateLimited: limited }));
      });
      child.stdin.end(prompt);
    });
    const raw = await readFile(outPath, "utf8");
    if (/usage limit|rate limit/i.test(raw) && !raw.includes("[")) throw new Error(`codex quota: ${raw.slice(0, 160)}`);
    const json = raw.slice(raw.indexOf("["), raw.lastIndexOf("]") + 1);
    return JSON.parse(json);
  } finally {
    await rm(isolated, { recursive: true, force: true });
  }
}

// ---- 2. pick ------------------------------------------------------------------------------

function pickPrompt(book, chapter, window, text) {
  return `You are annotating a nonfiction book for one curious reader on a long flight with no internet.
Book: "${book.title}" by ${book.author}. This is spine item ${chapter.spine}, part ${window + 1}.

Choose the 6-14 things in this passage that most reward a picture or a short explanation the book
does not give: specific people, places, military units, weapons and equipment, buildings, bridges,
parkways and public works, laws, institutions, events, and technical terms. Prefer what a reader
would genuinely want to SEE (a map, a photo, a portrait) or would otherwise have to look up.
Skip the obvious (e.g. "New York City", "the United States", "World War II"), skip the author
himself, skip anything with no plausible Wikipedia article, and pick each thing only once.

For each, give:
- "anchor": the EXACT words as they appear in the passage, copied character for character,
  2 to 8 words, at the place the thing is first named in this passage.
- "wikipedia": your best guess at the exact English Wikipedia article title.
- "kind": person | place | unit | equipment | structure | event | institution | term
- "why": one short phrase on what the note adds for this reader.

Reply with ONLY a JSON array, no prose.

PASSAGE:
${text}`;
}

async function pick(book) {
  const jobs = [];
  for (const chapter of book.chapters) {
    if (chapter.text.length < MIN_CHAPTER) continue;
    // Back matter is long and worthless here: source notes, the index, bibliography, credits.
    if (BACK_MATTER.test(chapter.href ?? "") || BACK_MATTER.test(chapter.text.slice(0, 80))) continue;
    for (let w = 0; w * WINDOW < chapter.text.length; w += 1) {
      const path = join(STATE, "picks", `${chapter.spine}-${w}.json`);
      if (!existsSync(path)) jobs.push({ chapter, w, path });
    }
  }
  log(`pick: ${jobs.length} windows to do`);
  await pool(jobs.slice(0, LIMIT), async ({ chapter, w, path }) => {
    const text = chapter.text.slice(w * WINDOW, (w + 1) * WINDOW);
    const picks = await codex(pickPrompt(book, chapter, w, text));
    // The anchor must really be in the text. A paraphrased anchor cannot be found in the reader.
    const kept = picks.filter((p) => p?.anchor && text.includes(norm(p.anchor)) && p.wikipedia);
    await writeJson(path, kept.map((p) => ({ ...p, anchor: norm(p.anchor), spine: chapter.spine })));
    log(`pick  ${chapter.spine}-${w}: ${kept.length}/${picks.length} anchors verified`);
  });
}

// ---- 3. resolve ---------------------------------------------------------------------------

async function wiki(title) {
  const path = join(STATE, "wiki", `${slug(title)}.json`);
  const cached = await readJson(path);
  if (cached && (cached.v === WIKI_VERSION || cached.missing)) return cached.missing ? null : cached;
  const fetchJson = async (url) => {
    const response = await fetch(url, { headers: { "user-agent": UA } });
    return response.ok ? response.json() : null;
  };
  let summary = await fetchJson(`https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title.replace(/ /g, "_"))}?redirect=true`);
  if (!summary || summary.type === "disambiguation") {
    const search = await fetchJson(`https://en.wikipedia.org/w/api.php?action=query&list=search&srlimit=1&format=json&srsearch=${encodeURIComponent(title)}`);
    const hit = search?.query?.search?.[0]?.title;
    summary = hit ? await fetchJson(`https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(hit.replace(/ /g, "_"))}`) : null;
  }
  if (!summary || summary.type === "disambiguation" || !summary.extract) {
    await writeJson(path, { missing: true, title });
    return null;
  }
  let credit = null;
  const image = summary.originalimage?.source ?? summary.thumbnail?.source ?? null;
  if (image) {
    const file = decodeURIComponent(image.split("?")[0].split("/").pop());
    const info = await fetchJson(`https://commons.wikimedia.org/w/api.php?action=query&format=json&prop=imageinfo&iiprop=extmetadata&titles=File:${encodeURIComponent(file)}`);
    const meta = Object.values(info?.query?.pages ?? {})[0]?.imageinfo?.[0]?.extmetadata;
    const strip = (s) => (s ?? "").replace(/<[^>]+>/g, "").trim();
    const artist = strip(meta?.Artist?.value).replace(/^(.+?)\1$/, "$1");
    credit = meta ? [artist, strip(meta.LicenseShortName?.value)].filter(Boolean).join(" · ") : "Wikipedia";
  }
  // The REST summary is one paragraph about the thing as it is today. The article's opening
  // sections carry its history, which is what a note about a 1971 base or a 1930s parkway needs.
  const long = await fetchJson(`https://en.wikipedia.org/w/api.php?action=query&format=json&prop=extracts&explaintext=1&exsectionformat=plain&exchars=5000&redirects=1&titles=${encodeURIComponent(summary.title)}`);
  const article = Object.values(long?.query?.pages ?? {})[0]?.extract ?? "";
  const value = {
    title: summary.title, description: summary.description ?? "", extract: summary.extract,
    article, coordinates: summary.coordinates ?? null,
    url: summary.content_urls?.desktop?.page ?? "", image, credit, v: WIKI_VERSION,
  };
  await writeJson(path, value);
  return value;
}

async function resolve() {
  const files = existsSync(join(STATE, "picks")) ? await readdir(join(STATE, "picks")) : [];
  const titles = new Set();
  for (const f of files) for (const p of await readJson(join(STATE, "picks", f), [])) titles.add(p.wikipedia);
  log(`resolve: ${titles.size} titles`);
  let n = 0;
  for (const title of titles) {
    await wiki(title);
    if (++n % 50 === 0) log(`resolve ${n}/${titles.size}`);
  }
}

// ---- 4. write -----------------------------------------------------------------------------

function sentenceAround(text, anchor) {
  const at = text.indexOf(anchor);
  const start = Math.max(0, text.lastIndexOf(". ", at - 1) + 2, at - 400);
  const end = Math.min(text.length, (text.indexOf(". ", at + anchor.length) + 1) || text.length, at + 500);
  return text.slice(start, end);
}

function writePrompt(book, items) {
  return `You write short margin notes for a reader of "${book.title}" by ${book.author}, read offline on a phone.
For each item you get the book's own sentence and the opening of the Wikipedia article it probably refers to.

For each item decide:
- If the Wikipedia article is NOT the same thing the book means (wrong person, wrong place, wrong era),
  set "keep": false.
- Otherwise set "keep": true and write "note": 2-4 plain sentences that add what the book does not
  say, aimed at the time and situation the book is describing: what it was then, its scale, when it
  was built or formed, where it sits, and briefly what became of it. Present-day trivia (current
  administrative status, current basing, renamings) only if it is genuinely interesting.
  Use ONLY facts in the Wikipedia text; never invent numbers or dates. Do not restate the book's
  sentence. No hype, no "notably".
  Also give "label": a short title for the note (the thing's name, maybe with a 2-4 word descriptor).

Reply with ONLY a JSON array of {"id", "keep", "label", "note"} in the same order.

ITEMS:
${items.map((it) => JSON.stringify({ id: it.id, book_sentence: it.context, wikipedia_title: it.wiki.title, wikipedia_description: it.wiki.description, wikipedia_text: (it.wiki.article || it.wiki.extract).slice(0, 3500) })).join("\n")}`;
}

async function write(book) {
  const byChapter = new Map(book.chapters.map((c) => [c.spine, c.text]));
  const files = existsSync(join(STATE, "picks")) ? (await readdir(join(STATE, "picks"))).sort() : [];
  const jobs = [];
  const seenTitles = new Set();   // one note per thing per book, at its first appearance
  for (const f of files.sort((a, b) => parseInt(a) - parseInt(b) || a.localeCompare(b))) {
    const out = join(STATE, "notes", f);
    const items = [];
    for (const p of await readJson(join(STATE, "picks", f), [])) {
      const resolved = await wiki(p.wikipedia);
      if (!resolved || seenTitles.has(resolved.title)) continue;
      seenTitles.add(resolved.title);
      items.push({ id: slug(`${p.spine}:${p.anchor}`), ...p, wiki: resolved, context: sentenceAround(byChapter.get(p.spine), p.anchor) });
    }
    if (items.length && !existsSync(out)) jobs.push({ items, out, f });
  }
  log(`write: ${jobs.length} windows to do`);
  await pool(jobs.slice(0, LIMIT), async ({ items, out, f }) => {
    const notes = await codex(writePrompt(book, items));
    const byId = new Map(notes.map((n) => [n.id, n]));
    const kept = items.filter((it) => byId.get(it.id)?.keep && byId.get(it.id)?.note).map((it) => ({
      id: it.id, spine: it.spine, anchor: it.anchor, kind: it.kind,
      label: byId.get(it.id).label || it.wiki.title, note: byId.get(it.id).note,
      source: it.wiki.url, image: it.wiki.image, credit: it.wiki.credit,
      coordinates: it.wiki.coordinates,
    }));
    await writeJson(out, kept);
    log(`write ${f}: kept ${kept.length}/${items.length}`);
  });
}

// ---- 5. bundle ----------------------------------------------------------------------------

async function bundle(book) {
  const byChapter = new Map(book.chapters.map((c) => [c.spine, c.text]));
  const dir = join(STATE, "notes");
  const all = [];
  for (const f of existsSync(dir) ? await readdir(dir) : []) {
    if (!f.endsWith(".json")) continue;
    for (const n of await readJson(join(dir, f), [])) {
      if (!byChapter.get(n.spine)?.includes(n.anchor)) continue; // non-LLM check: still verbatim
      all.push(n);
    }
  }
  all.sort((a, b) => a.spine - b.spine || byChapter.get(a.spine).indexOf(a.anchor) - byChapter.get(b.spine).indexOf(b.anchor));
  await mkdir(join(STATE, "images"), { recursive: true });
  for (const n of all) {
    if (!n.image) continue;
    const name = `${slug(n.image)}.jpg`;
    const path = join(STATE, "images", name);
    if (!existsSync(path)) {
      const response = await fetch(n.image, { headers: { "user-agent": UA } });
      if (!response.ok) { n.image = null; continue; }
      const raw = join(STATE, "images", `${name}.raw`);
      await writeFile(raw, Buffer.from(await response.arrayBuffer()));
      // 900px on the long edge is sharp on a phone sheet and keeps a whole book's pictures small.
      await run("sips", ["-s", "format", "jpeg", "-s", "formatOptions", "70", "-Z", "900", raw, "--out", path]).catch(() => null);
      await rm(raw, { force: true });
      if (!existsSync(path)) { n.image = null; continue; }
    }
    n.imageFile = name;
  }
  for (const n of all) {
    const c = n.coordinates;
    if (!c || !Number.isFinite(c.lat) || !Number.isFinite(c.lon)) continue;
    const name = `map-${slug(`${c.lat},${c.lon},ne-v1`)}.jpg`;
    const path = join(STATE, "images", name);
    if (!existsSync(path)) {
      try { await locatorMap(c.lat, c.lon, path); } catch (e) { log("map", n.label, e.message); continue; }
    }
    n.mapFile = name;
  }
  const notes = all.map(({ image, imageFile, mapFile, coordinates, ...rest }) => ({
    ...rest, image: imageFile ?? null, map: mapFile ?? null,
  }));
  await writeJson(join(STATE, "notes.json"), { bookId, title: book.title, notes });
  log(`bundle: ${notes.length} notes, ${notes.filter((n) => n.image).length} pictures, ${notes.filter((n) => n.map).length} maps`);
  return notes;
}

// ---- 6. publish ---------------------------------------------------------------------------

async function publish() {
  const { notes } = await readJson(join(STATE, "notes.json"));
  for (const name of new Set(notes.flatMap((n) => [n.image, n.map]).filter(Boolean))) {
    await put(`notes/${bookId}/${name}`, await readFile(join(STATE, "images", name)), {
      access: "private", contentType: "image/jpeg", addRandomSuffix: false, allowOverwrite: true, token,
    });
  }
  const version = slug(JSON.stringify(notes));
  await put(`notes/${bookId}.json`, JSON.stringify({ version, notes }), {
    access: "private", contentType: "application/json", addRandomSuffix: false, allowOverwrite: true, token,
  });
  // Notes first, index second: the shelf never points at a version that is not there yet.
  const existing = await get("notes/index.json", { access: "private", token, useCache: false });
  const index = existing ? await new Response(existing.stream).json() : {};
  index[bookId] = version;
  await put("notes/index.json", JSON.stringify(index, null, 2), {
    access: "private", contentType: "application/json", addRandomSuffix: false, allowOverwrite: true, token,
  });
  log(`publish: ${notes.length} notes -> notes/${bookId}.json`);
}

const book = await chapters();
log(`${book.title} — ${book.chapters.length} spine items`);
const stages = { pick: () => pick(book), resolve, write: () => write(book), bundle: () => bundle(book), publish };
for (const [name, stage] of Object.entries(stages)) {
  if (ONLY_STAGE && ONLY_STAGE !== name) continue;
  await stage();
}
