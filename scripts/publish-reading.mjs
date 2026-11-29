#!/usr/bin/env node
/**
 * Put what you are part-way through onto the phone.
 *
 * Reads PaperLibrary's own config — the same reading progress and spine positions the desktop
 * reader keeps — picks the EPUBs you are genuinely mid-way through, and publishes them to a
 * PRIVATE blob store. Anything you have finished, or stopped reading, is pruned.
 *
 * Idempotent: run it as often as you like. It uploads only what has changed.
 *
 *   node scripts/publish-reading.mjs [--dry-run]
 */
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { del, get, list, put } from "@vercel/blob";

import { progressFromSpine, spineFromCfi } from "./progress.mjs";

const run = promisify(execFile);
const RC = join(homedir(), "Library/Preferences/paperlibraryrc");
const CATALOG = join(homedir(), "Projects/PaperLibrary/catalog.db");
const ICLOUD_BOOKS = join(homedir(), "Library/Mobile Documents/iCloud~com~apple~iBooks/Documents");
const BOOKS_CONTAINER = join(homedir(), "Library/Containers/com.apple.iBooksX/Data/Documents");
const DRY = process.argv.includes("--dry-run");
const FINISHED = 0.98;      // matches PaperLibrary's own "still reading" band
const MAX_BOOKS = 8;        // a shelf, not a library
const MIN_REAL_BYTES = 20_000; // below this it is an iCloud placeholder or a test fixture, not a book

// Paths that are never worth carrying onto a plane: the public-domain starter pack that ships
// with the app, and the test corpus. Both are full of part-opened Gutenberg samples that look
// exactly like books you are half way through, because technically you are.
/**
 * The shelf, chosen rather than computed.
 *
 * Reading progress alone produces a shelf of whatever you last tapped, which on this library
 * meant three Gutenberg samples and a test fixture. These are picked to suit a long flight and
 * the person taking it: two that are already part-read, one doorstop, and a spread wide enough
 * that no single mood has to carry fourteen hours. Matched against Apple Books by title.
 */
const PICKS = [
  "The Power Broker",                 // already 15% in, and a flight is the only place it fits
  "Stories of Your Life and Others",  // already 13% in per Books; short stories survive interruption
  "Red Mars",                         // 1.6% in, and the climate-futures reading feeds the writing
  "Seeing Like a State",              // the argument against optimising one number, at book length
  "The Dawn of Everything",           // 69% in per Books, and the last chapter is the payoff
  "Platoon Leader",                   // McDonough's Vietnam command memoir; in the corpus, not Books
];

const EXCLUDED = [/\/starter-public-domain\//, /\/autotests\//, /\/PaperLibrary-dev\//];

const token = process.env.BLOB_READ_WRITE_TOKEN;
if (!token) {
  console.error("BLOB_READ_WRITE_TOKEN is not set. `vercel env pull .env.local` in the away repo, then source it.");
  process.exit(1);
}

/** Parse a KConfig-style ini into { group: { key: value } }. Groups can contain [ ] in the name. */
function parseConfig(text) {
  const groups = {};
  let current = "";
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("[") && line.endsWith("]")) {
      current = line.slice(1, -1);
      groups[current] ??= {};
      continue;
    }
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    groups[current] ??= {};
    groups[current][line.slice(0, eq)] = line.slice(eq + 1);
  }
  return groups;
}

/** PaperLibrary's own key functions, so we look up exactly what it wrote. */
const positionKey = (path) => createHash("sha1").update(path, "utf8").digest("hex");
const progressKey = (path) => createHash("sha256").update(`file://${encodeURI(path)}`, "utf8").digest("hex");
const titleKey = (title) => title.toLowerCase().replace(/[^a-z0-9]+/g, "");

function portableTimestampMillis(value) {
  if (typeof value !== "string" || !/(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) {
    return NaN;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : NaN;
}

function portableLocatorFromSavedPosition(saved) {
  const [spineRaw, , timestampRaw, fractionRaw] = String(saved ?? "").split(",");
  const spine = /^\d+$/.test(spineRaw ?? "") ? Number(spineRaw) : NaN;
  const fraction = Number(fractionRaw);
  if (!Number.isInteger(spine) || spine < 0 || !Number.isFinite(fraction)
      || !String(fractionRaw ?? "").trim() || fraction < 0 || fraction > 1
      || !Number.isFinite(portableTimestampMillis(timestampRaw))) {
    return null;
  }
  return { spine, fraction, ts: new Date(timestampRaw).toISOString() };
}

function locatorIsNewer(candidate, existing) {
  const candidateTimestamp = portableTimestampMillis(candidate?.ts);
  const existingTimestamp = portableTimestampMillis(existing?.ts);
  return Number.isFinite(candidateTimestamp)
    && (!Number.isFinite(existingTimestamp) || candidateTimestamp > existingTimestamp);
}

async function readPositionsSnapshot() {
  // `null` is the one safe empty-store signal. Auth, transport and JSON failures must escape:
  // publishing `{}` after an uncertain read would erase the phone's flight.
  const result = await get("positions.json", { access: "private", useCache: false, token });
  if (!result) {
    return { positions: {}, etag: null };
  }
  const positions = await new Response(result.stream).json();
  if (!positions || typeof positions !== "object" || Array.isArray(positions)) {
    throw new Error("positions.json is not an object");
  }
  return { positions, etag: result.blob.etag };
}

/**
 * The timestamp on a seeded starting place. A seed is a guess, not a read: stamped with the
 * publish time it would beat every page the phone read offline before this publish and uploads
 * after it, and the reader would be moved back to the seed. Stamped this old, any real read wins.
 */
const SEED_TS = "2000-01-01T00:00:00.000Z";

async function reconcilePositions(reading, fromBooks) {
  for (let attempt = 1; attempt <= 6; attempt += 1) {
    const snapshot = await readPositionsSnapshot();
    const stored = { ...snapshot.positions };

    // Positions for books that left the shelf are kept. A book drops off for reasons that say
    // nothing about the reader (the eight-book cap, an iCloud placeholder, a changed pick), and
    // the phone's outbox is already empty once the server acknowledged it, so deleting here is
    // the only copy gone. Kept, a returning book resumes where it was instead of being re-seeded.
    // The map holds one small locator per book ever shelved; it does not need pruning.

    for (const book of reading) {
      const key = id(book);
      if (locatorIsNewer(book.portableLocator, stored[key])) {
        stored[key] = book.portableLocator;
        console.log(`  mac    ${book.title} — publishing newer PaperLibrary position`);
        continue;
      }
      const apple = fromBooks.get(book.title.toLowerCase().replace(/[^a-z0-9]+/g, ""));
      if (apple && !stored[key]) {
        // Apple Books knows an exact place for a book the shared store has never seen. It has no
        // trustworthy modification timestamp, so it is a seed only; absence of a CFI is not proof
        // that this location is newer than an existing phone or PaperLibrary locator.
        stored[key] = { spine: spineFromCfi(apple.cfi), fraction: 0, cfi: apple.cfi, ts: SEED_TS };
        console.log(`  books  ${book.title} — resuming from Apple Books`);
        continue;
      }
      if (!stored[key]) {
        // The Mac's spine index is exact; its scroll offset is in pixels and cannot travel, so a
        // fresh book starts at the top of the right chapter rather than in a wrong place.
        stored[key] = { spine: book.spine, fraction: 0, ts: SEED_TS };
      }
    }

    try {
      await put("positions.json", JSON.stringify(stored, null, 2), {
        access: "private",
        contentType: "application/json",
        addRandomSuffix: false,
        allowOverwrite: snapshot.etag !== null,
        // get() reports a weak ETag (W/"…"); ifMatch uses strong comparison, under which a
        // weak tag matches nothing. Strip the marker or this write fails against every state.
        ...(snapshot.etag ? { ifMatch: snapshot.etag.replace(/^W\//, "") } : {}),
        token,
      });
      return;
    } catch (writeError) {
      // Re-read after a failed conditional write. A changed ETag is a clean race with the API
      // (or an ambiguous success); merge that winner on the next attempt. An unchanged object
      // means the failure was operational and must be surfaced rather than spun into data loss.
      const current = await readPositionsSnapshot().catch(() => null);
      if (!current || current.etag === snapshot.etag) {
        throw writeError;
      }
    }
  }
  throw new Error("positions.json stayed contended after six publish attempts");
}

const config = parseConfig(await readFile(RC, "utf8"));
const positions = config["EpubWebReader Positions"] ?? {};
const byPath = config.ReadingProgress ?? {};
const byTitle = config.ReadingProgressByTitle ?? {};

/**
 * Apple Books stores an EPUB as a DIRECTORY, not a zip. Handing one to a reader is meaningless,
 * and `stat().size` on it reports the directory entry — a few hundred bytes — which reads
 * exactly like an undownloaded iCloud placeholder. Zip it back into the file an EPUB is.
 *
 * mimetype must be first and stored uncompressed; the rest follows deflated. `zip -X` keeps the
 * macOS extended attributes out.
 */
async function zipBundle(dir) {
  const scratch = await mkdtemp(join(tmpdir(), "away-"));
  const out = join(scratch, "book.epub");
  await run("zip", ["-X", "-0", out, "mimetype"], { cwd: dir }).catch(() => {});
  await run("zip", ["-Xr9D", out, ".", "-x", "mimetype", "-x", "*.plist", "-x", ".*"], { cwd: dir });
  return { path: out, cleanup: () => rm(scratch, { recursive: true, force: true }) };
}

/**
 * Where Apple Books thinks you are, as an EPUB CFI.
 *
 * Books keeps a per-book location record in AEAnnotation (annotation type 3) and the library
 * metadata in BKLibrary; the two join on the asset id. Both are opened read-only WITHOUT
 * immutable=1 — Books is a live writer that can go a month without checkpointing, so a read
 * that ignores the -wal sidecar answers from a stale snapshot and reports positions you left
 * behind weeks ago.
 *
 * A CFI is worth far more than the percentage next to it. It names an exact place, and because
 * the file we serve is the same bundle Books read from, the reader can resolve it exactly.
 */
async function appleBooksLocations() {
  const byTitle = new Map();
  const ae = join(BOOKS_CONTAINER, "AEAnnotation");
  const bk = join(BOOKS_CONTAINER, "BKLibrary");
  let aeDb, bkDb;
  try {
    const { readdir } = await import("node:fs/promises");
    aeDb = (await readdir(ae)).find((f) => f.endsWith(".sqlite"));
    bkDb = (await readdir(bk)).find((f) => f.endsWith(".sqlite"));
  } catch {
    return byTitle; // Apple Books not installed here
  }
  if (!aeDb || !bkDb) return byTitle;

  const sql = `ATTACH DATABASE 'file:${join(bk, bkDb)}?mode=ro' AS bk;
    SELECT l.ZTITLE, COALESCE(l.ZREADINGPROGRESS, 0), a.ZANNOTATIONLOCATION
    FROM bk.ZBKLIBRARYASSET l JOIN ZAEANNOTATION a ON a.ZANNOTATIONASSETID = l.ZASSETID
    WHERE a.ZANNOTATIONTYPE = 3 AND a.ZANNOTATIONLOCATION IS NOT NULL;`;
  try {
    const { stdout } = await run("sqlite3", [`file:${join(ae, aeDb)}?mode=ro`, sql], { maxBuffer: 8 << 20 });
    for (const line of stdout.split("\n")) {
      const [title, progress, cfi] = line.split("|");
      if (!title || !cfi) continue;
      byTitle.set(title.toLowerCase().replace(/[^a-z0-9]+/g, ""), { cfi, progress: Number(progress) || 0 });
    }
  } catch {
    // No sqlite3, or Books denied us. Positions simply stay as they were.
  }
  return byTitle;
}

/** Byte size of each spine document of an exploded Apple Books bundle, in spine order. */
async function spineSizesForBundle(dir) {
  try {
    const { readdir, readFile, stat: statFile } = await import("node:fs/promises");
    const walk = async (root) => {
      const out = [];
      for (const entry of await readdir(root, { withFileTypes: true })) {
        const full = join(root, entry.name);
        if (entry.isDirectory()) out.push(...(await walk(full)));
        else out.push(full);
      }
      return out;
    };
    const files = await walk(dir);
    const opfPath = files.find((f) => f.endsWith(".opf"));
    if (!opfPath) return [];
    const opf = await readFile(opfPath, "utf8");
    const hrefById = new Map();
    for (const item of opf.match(/<item\b[^>]*>/g) ?? []) {
      const id = /\bid="([^"]+)"/.exec(item)?.[1];
      const href = /\bhref="([^"]+)"/.exec(item)?.[1];
      if (id && href) hrefById.set(id, decodeURIComponent(href));
    }
    const opfDir = dirname(opfPath);
    const sizes = [];
    for (const ref of opf.match(/<itemref\b[^>]*>/g) ?? []) {
      const idref = /\bidref="([^"]+)"/.exec(ref)?.[1];
      const href = idref ? hrefById.get(idref) : null;
      if (!href) { sizes.push(0); continue; }
      const info = await statFile(join(opfDir, href)).catch(() => null);
      sizes.push(info?.size ?? 0);
    }
    return sizes;
  } catch {
    return []; // an unreadable bundle simply has no percentage; never fatal to a publish
  }
}

/** Turn a filename-derived title into something readable when the library has no better one. */
function tidyTitle(raw) {
  return raw
    .replace(/[_]+/g, " ")
    .replace(/-[0-9a-f]{6,}$/i, "")       // the import hash suffix
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\b\p{Ll}/gu, (c) => c.toUpperCase());
}

/** Every EPUB PaperLibrary knows about, with whatever it knows about the reader's place in it. */
const candidates = [];
for (const [group, entries] of Object.entries(config)) {
  const match = group.match(/^Library\]\[(.+)$/);
  if (!match) continue;
  const path = match[1];
  if (!path.toLowerCase().endsWith(".epub")) continue;

  const named = Boolean(entries.Title);
  const title = entries.Title || tidyTitle(basename(path, ".epub"));
  const author = (entries.Description ?? "").split("\u00b7")[0].trim();
  const opens = Number.parseInt(entries.OpenCount ?? "0", 10) || 0;
  const lastOpened = Number.parseInt(entries.LastOpened ?? "0", 10) || 0;

  const progress = Number(byPath[progressKey(path)] ?? byTitle[titleKey(title)] ?? NaN);
  const savedPosition = positions[positionKey(path)] ?? "";
  const [spineRaw] = savedPosition.split(",");
  // Digits only, as for the portable locator: parseInt would take "-1" and seed a spine the
  // server rejects, and one invalid locator fails every read of positions.json.
  const spine = /^\d+$/.test((spineRaw ?? "").trim()) ? Number(spineRaw) : NaN;
  const portableLocator = portableLocatorFromSavedPosition(savedPosition);

  candidates.push({
    path, title, author, progress, named, opens, lastOpened,
    spine: Number.isFinite(spine) ? spine : 0,
    portableLocator,
  });
}

const reading = [];
const seen = new Set();

/**
 * EPUBs held in the PaperLibrary corpus, keyed by normalised title. A catalog title often carries
 * a subtitle ("Platoon Leader: A Memoir of Command in Combat"), so the part before the colon is
 * indexed too and a pick can name the book the way a person would.
 */
async function catalogEpubs() {
  const byTitle = new Map();
  try {
    const { stdout } = await run("sqlite3", ["-separator", "\t", `file:${CATALOG}?mode=ro`,
      "SELECT title, authors, pdf_path FROM papers WHERE pdf_path LIKE '%.epub' AND COALESCE(pdf_evicted, 0) = 0;"],
      { maxBuffer: 8 << 20 });
    for (const line of stdout.split("\n")) {
      const [title, author, path] = line.split("\t");
      if (!title || !path) continue;
      for (const key of [titleKey(title), titleKey(title.split(":")[0])]) {
        if (key && !byTitle.has(key)) byTitle.set(key, { title, author: author ?? "", path });
      }
    }
  } catch {
    // No corpus on this machine, or no sqlite3. Picks fall back to Apple Books alone.
  }
  return byTitle;
}

/** Resolve one pick to a corpus EPUB or a real Apple Books bundle (zipped into a proper EPUB). */
async function fromPicks(applePositions) {
  let entries = [];
  try {
    const { readdir } = await import("node:fs/promises");
    entries = await readdir(ICLOUD_BOOKS);
  } catch {
    // No Apple Books library; corpus picks still resolve.
  }
  const corpus = await catalogEpubs();
  const norm = (t) => t.toLowerCase().replace(/[^a-z0-9]+/g, "");
  for (const wanted of PICKS) {
    const hit = entries.find((e) => e.toLowerCase().endsWith(".epub") && norm(basename(e, ".epub")) === norm(wanted));
    if (!hit) {
      const held = corpus.get(norm(wanted));
      const info = held ? await stat(held.path).catch(() => null) : null;
      if (!held || !info?.isFile() || info.size < MIN_REAL_BYTES) {
        console.warn(`  miss   ${wanted} — not in Apple Books or the PaperLibrary corpus`);
        continue;
      }
      // The desktop app opens corpus books at this same path, so its saved position and progress
      // (keyed by path) apply directly.
      const known = candidates.find((c) => c.path === held.path);
      reading.push({
        path: held.path, readFrom: held.path, bytes: info.size,
        title: wanted, author: known?.author || held.author,
        progress: known?.progress ?? NaN, spine: known?.spine ?? 0,
        portableLocator: known?.portableLocator ?? null,
      });
      seen.add(norm(wanted));
      seen.add(norm(known?.title ?? held.title));
      continue;
    }
    const dir = join(ICLOUD_BOOKS, hit);
    const info = await stat(dir).catch(() => null);
    if (!info?.isDirectory()) continue;
    const packed = await zipBundle(dir).catch((e) => { console.warn(`  fail   ${wanted} — ${e.message}`); return null; });
    if (!packed) continue;
    const bytes = (await stat(packed.path)).size;
    if (bytes < MIN_REAL_BYTES) { await packed.cleanup(); console.warn(`  skip   ${wanted} — not downloaded`); continue; }
    const known = candidates.find((c) => norm(c.title) === norm(wanted));
    // A pick usually is not in PaperLibrary's own library at all, so it has no progress there and
    // Books' ZREADINGPROGRESS is 0 for all but a handful of titles. The position Books really has
    // is the CFI, so derive the percentage from that rather than reporting "—" for a book that is
    // most of the way read.
    const apple = applePositions?.get(norm(wanted));
    let progress = known?.progress ?? NaN;
    if (!Number.isFinite(progress)) {
      // Books' own percentage first when it has one -- it knows the rendered length, which bytes
      // only approximate. It is empty for all but a handful of titles, and only then is the CFI
      // the better source: a book 69% read reporting "—" is worse than an approximation.
      progress = Number.isFinite(apple?.progress) && apple.progress > 0
        ? apple.progress
        : (apple?.cfi ? progressFromSpine(spineFromCfi(apple.cfi), await spineSizesForBundle(dir)) : NaN);
    }
    reading.push({
      path: dir, readFrom: packed.path, cleanup: packed.cleanup, bytes,
      title: wanted, author: known?.author ?? "", progress, spine: known?.spine ?? 0,
      portableLocator: known?.portableLocator ?? null,
    });
    seen.add(norm(wanted));
  }
}
// Read once, up front: the picks need it to derive their percentage, and reconcilePositions needs
// it again below. The query is read-only and cheap, but running it twice invites the two callers
// to disagree about what Books said.
const applePositions = await appleBooksLocations();
await fromPicks(applePositions);

// Then anything in the local library you have actually come back to. Reopening is the signal: a
// title and a percentage do not separate a book you are reading from one a bulk import opened
// once on your behalf, and returning to it is the only one of these that is a choice.
for (const book of candidates) {
  if (EXCLUDED.some((re) => re.test(book.path))) continue;
  if (book.progress >= FINISHED) continue;
  if (book.opens < 2) continue;
  const norm = book.title.toLowerCase().replace(/[^a-z0-9]+/g, "");
  if (seen.has(norm)) continue;
  const info = await stat(book.path).catch(() => null);
  if (!info || info.size < MIN_REAL_BYTES) continue;
  reading.push({ ...book, readFrom: book.path, bytes: info.size });
  seen.add(norm);
}

if (reading.length > MAX_BOOKS) {
  for (const dropped of reading.slice(MAX_BOOKS)) console.log(`  over   ${dropped.title}`);
  await Promise.all(reading.slice(MAX_BOOKS).map((b) => b.cleanup?.()));
  reading.length = MAX_BOOKS;
}

if (reading.length === 0) {
  console.log("Nothing part-read on disk. Open a book on the Mac first.");
  process.exit(0);
}

const id = (book) => createHash("sha1").update(book.path).digest("hex").slice(0, 12);
const blobPath = (book) => `books/${id(book)}.epub`;

const existing = DRY ? [] : (await list({ token })).blobs;
const have = new Map(existing.map((b) => [b.pathname, b.size]));
let previousManifest = [];
if (!DRY) {
  const result = await get("manifest.json", { access: "private", useCache: false, token });
  if (result) {
    previousManifest = await new Response(result.stream).json();
    if (!Array.isArray(previousManifest)) throw new Error("manifest.json is not an array");
  }
}
const previousVersion = new Map(previousManifest.map((book) => [book.path, book.contentVersion]));

const manifest = [];
for (const book of reading) {
  const pathname = blobPath(book);
  const content = await readFile(book.readFrom);
  const contentBytes = content.byteLength;
  // The URL is stable for a source book; this digest lets clients make the cache key immutable.
  const contentVersion = createHash("sha256").update(content).digest("hex").slice(0, 16);
  manifest.push({
    id: id(book),
    title: book.title,
    author: book.author,
    bytes: contentBytes,
    path: pathname,
    // Stable match hints for the desktop sidecar. Never publish the plaintext source path.
    sourcePathKey: positionKey(book.path),
    sourceNameKey: titleKey(basename(book.path, ".epub")),
    contentVersion,
  });
  const already = have.get(pathname);
  const pct = Number.isFinite(book.progress) ? `${(book.progress * 100).toFixed(0)}%`.padStart(4) : "   —";
  if (already === contentBytes && previousVersion.get(pathname) === contentVersion) {
    console.log(`  have  ${pct}  ${book.title}`);
    continue;
  }
  console.log(`  send  ${pct}  ${book.title}  ${(contentBytes / 1e6).toFixed(1)} MB`);
  if (!DRY) {
    await put(pathname, content, {
      access: "private",
      contentType: "application/epub+zip",
      addRandomSuffix: false,
      allowOverwrite: true,
      token,
    });
  }
}

// Anything under books/ that is no longer part-read has been finished or set aside.
const keep = new Set(manifest.map((b) => b.path));
const obsoleteBooks = existing.filter((blob) => blob.pathname.startsWith("books/") && !keep.has(blob.pathname));
if (DRY) {
  for (const blob of obsoleteBooks) {
    console.log(`  prune        ${blob.pathname}`);
  }
}

// Seed positions for books the phone has not seen, without clobbering newer phone reads.
if (!DRY) {
  await put("manifest.json", JSON.stringify(manifest, null, 2), {
    access: "private",
    contentType: "application/json",
    addRandomSuffix: false,
    allowOverwrite: true,
    token,
  });

  // Remember every book ever shelved, by the same non-secret match keys the manifest carries, so
  // pull-positions can still hand the Mac a place read in a book that has since left the shelf.
  // Additive: an entry is never dropped, and the shelf's current entry replaces an older one.
  const shelvedResult = await get("shelved.json", { access: "private", useCache: false, token });
  const shelved = shelvedResult ? await new Response(shelvedResult.stream).json() : [];
  if (!Array.isArray(shelved)) throw new Error("shelved.json is not an array");
  const identities = new Map(shelved.filter((entry) => entry && typeof entry.id === "string").map((entry) => [entry.id, entry]));
  for (const book of [...previousManifest, ...manifest]) {
    identities.set(book.id, { id: book.id, title: book.title, sourcePathKey: book.sourcePathKey, sourceNameKey: book.sourceNameKey });
  }
  await put("shelved.json", JSON.stringify([...identities.values()], null, 2), {
    access: "private",
    contentType: "application/json",
    addRandomSuffix: false,
    allowOverwrite: true,
    token,
  });

  // Publish the new manifest first. If cleanup fails, an unreferenced blob is harmless; deleting
  // first could leave the still-live manifest pointing at a missing book.
  for (const blob of obsoleteBooks) {
    console.log(`  prune        ${blob.pathname}`);
    await del(blob.pathname, { token });
  }

  const fromBooks = applePositions;
  await reconcilePositions(reading, fromBooks);
}

await Promise.all(reading.map((b) => b.cleanup?.()));

const total = manifest.reduce((sum, b) => sum + b.bytes, 0);
console.log(`\n${manifest.length} book${manifest.length === 1 ? "" : "s"}, ${(total / 1e6).toFixed(1)} MB${DRY ? " (dry run)" : " -> blob (private)"}`);
