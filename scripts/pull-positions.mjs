#!/usr/bin/env node
/**
 * Pull Away's private position store into a local, non-secret sidecar for PaperLibrary.
 *
 * The desktop app deliberately never receives a Blob token and never talks to the network.
 * This script is the trust boundary: it reads the private cloud objects, validates the small
 * subset of metadata the reader needs, and atomically replaces an owner-only AppData file.
 *
 *   node scripts/pull-positions.mjs
 *   node scripts/pull-positions.mjs --output /tmp/away-remote-positions.json
 */
import { get } from "@vercel/blob";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, chmod, mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

export const SIDECAR_SCHEMA = "paperlibrary.away_positions.v1";
const MANIFEST = "manifest.json";
const POSITIONS = "positions.json";
const SHELVED = "shelved.json";

/** Match PaperLibrary's case- and punctuation-insensitive title bridge. */
export function identityKey(value) {
  return Array.from(String(value ?? "").normalize("NFKC").toLocaleLowerCase("en"))
    .filter((character) => /[\p{L}\p{N}]/u.test(character))
    .join("");
}

function validTimestamp(value) {
  return typeof value === "string"
    && value.length <= 64
    && /(?:Z|[+-]\d{2}:\d{2})$/i.test(value)
    && Number.isFinite(Date.parse(value));
}

function validCfi(cfi) {
  return typeof cfi === "string" && cfi.length <= 2048 && /^epubcfi\(\/6\/\d+[^!]*!\/[^)]*\)$/.test(cfi);
}

function cleanLocator(value) {
  if (!value || !Number.isInteger(value.spine) || value.spine < 0
      || typeof value.fraction !== "number" || !Number.isFinite(value.fraction)
      || value.fraction < 0 || value.fraction > 1 || !validTimestamp(value.ts)) {
    return null;
  }
  return {
    spine: value.spine,
    fraction: value.fraction,
    // The exact place, so the desktop can resume on the word rather than a fraction of the
    // chapter. A CFI names a position in the book's own markup; it carries no path or secret.
    ...(validCfi(value.cfi) ? { cfi: value.cfi } : {}),
    ts: new Date(value.ts).toISOString(),
  };
}

/**
 * Every book the sidecar can name: the current shelf, plus every book ever shelved.
 *
 * A book leaves the shelf for reasons that say nothing about the reader (the eight-book cap, a
 * changed pick), often while the phone still holds unsent pages of it. Its position reaches the
 * store on landing; matching only the current shelf would never hand it to the Mac. The shelf
 * entry wins where both name the same id.
 */
export function knownBooks(manifest, shelved) {
  const byId = new Map();
  for (const entry of [...(Array.isArray(shelved) ? shelved : []), ...(Array.isArray(manifest) ? manifest : [])]) {
    if (entry && typeof entry.id === "string" && entry.id) byId.set(entry.id, entry);
  }
  return [...byId.values()];
}

/**
 * Convert the two private Blob objects to the intentionally narrow desktop contract.
 *
 * No blob URL, token, full source path, author, or book content crosses this boundary.
 */
export function buildSidecar(manifest, positions, pulledAt = new Date()) {
  const books = Object.create(null);
  for (const entry of Array.isArray(manifest) ? manifest : []) {
    if (!entry || typeof entry.id !== "string" || !entry.id || typeof entry.title !== "string") {
      continue;
    }
    const hasLocator = positions && typeof positions === "object" && !Array.isArray(positions)
      && Object.prototype.hasOwnProperty.call(positions, entry.id);
    const locator = hasLocator ? cleanLocator(positions[entry.id]) : null;
    if (!locator) {
      continue;
    }
    const titleKey = identityKey(entry.title);
    const pathKey = typeof entry.sourcePathKey === "string" && /^[a-f0-9]{40}$/i.test(entry.sourcePathKey)
      ? entry.sourcePathKey.toLowerCase()
      : "";
    const basenameKey = typeof entry.sourceNameKey === "string" && entry.sourceNameKey
      ? identityKey(entry.sourceNameKey)
      : titleKey;
    books[entry.id] = {
      bookId: entry.id,
      titleKey,
      pathKey,
      basenameKey,
      locator,
    };
  }
  return {
    schema: SIDECAR_SCHEMA,
    pulledAt: pulledAt.toISOString(),
    books,
  };
}

async function readPrivateJson(pathname, fallback) {
  const token = process.env.BLOB_READ_WRITE_TOKEN;
  if (!token) {
    throw new Error("BLOB_READ_WRITE_TOKEN is not set");
  }
  const result = await get(pathname, { access: "private", useCache: false, token });
  if (!result) {
    return fallback;
  }
  return new Response(result.stream).json();
}

export function defaultOutputPath() {
  if (process.env.PAPERLIBRARY_AWAY_REMOTE_POSITIONS) {
    return process.env.PAPERLIBRARY_AWAY_REMOTE_POSITIONS;
  }
  if (process.platform === "darwin") {
    return join(homedir(), "Library", "Application Support", "paperlibrary", "away-remote-positions.json");
  }
  const dataHome = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share");
  return join(dataHome, "paperlibrary", "away-remote-positions.json");
}

/** Same-directory fsync + rename, so the reader sees either the old complete file or the new one. */
export async function atomicWriteJson(outputPath, value) {
  const parent = dirname(outputPath);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const temporary = join(parent, `.${basename(outputPath)}.${process.pid}.${randomUUID()}.tmp`);
  let handle;
  try {
    handle = await open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(temporary, outputPath);
    await chmod(outputPath, 0o600);

    // Persist the directory entry where the platform permits opening directories.
    const directory = await open(parent, constants.O_RDONLY).catch(() => null);
    if (directory) {
      await directory.sync().catch(() => {});
      await directory.close();
    }
  } catch (error) {
    await handle?.close().catch(() => {});
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

/**
 * True when the file already says this, whenever it was pulled. The job runs every 30 seconds and the
 * phone changes a few times a day: rewriting and logging the rest was 2,880 flushed writes a day and a
 * 70 MB log (Dec 2026).
 */
export async function alreadyWritten(outputPath, sidecar) {
  try {
    const saved = JSON.parse(await readFile(outputPath, "utf8"));
    return saved.schema === sidecar.schema && JSON.stringify(saved.books) === JSON.stringify(sidecar.books);
  } catch {
    return false;
  }
}

function outputArgument(argv) {
  const index = argv.indexOf("--output");
  if (index < 0) {
    return defaultOutputPath();
  }
  if (!argv[index + 1]) {
    throw new Error("--output requires a path");
  }
  return argv[index + 1];
}

async function main() {
  const output = outputArgument(process.argv.slice(2));
  const [manifest, shelved, positions] = await Promise.all([
    readPrivateJson(MANIFEST, []),
    readPrivateJson(SHELVED, []),
    readPrivateJson(POSITIONS, {}),
  ]);
  const sidecar = buildSidecar(knownBooks(manifest, shelved), positions);
  if (await alreadyWritten(output, sidecar)) return;
  await atomicWriteJson(output, sidecar);
  await access(output, constants.R_OK);
  console.log(`Pulled ${Object.keys(sidecar.books).length} Away position(s) to ${output}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`Could not pull Away positions: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
