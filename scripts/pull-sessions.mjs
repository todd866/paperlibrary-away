/**
 * Bring the phone's reading sittings back to the Mac.
 *
 * The desktop sessions panel derives its own sittings from reading-history.jsonl, which is
 * desktop-only. Without this, a flight shows up there as progress with no sitting behind it.
 *
 * Deliberately a separate file from away-remote-positions.json. That sidecar is pulled every 30
 * seconds and carries only a spine index; this carries reading-activity timestamps, which is a
 * different class of data and does not belong in the file that answers "where am I in the book".
 *
 * Reads the private blob store directly, as pull-positions.mjs does. Writes JSONL because the
 * desktop already parses that shape and the file only ever grows.
 */
import { constants } from "node:fs";
import { randomUUID } from "node:crypto";
import { access, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import { get } from "@vercel/blob";

const SESSIONS = "sessions.json";
export const SESSION_SCHEMA = "paperlibrary.reading_session.v1";

export function defaultOutputPath() {
  if (process.env.PAPERLIBRARY_AWAY_REMOTE_SESSIONS) {
    return process.env.PAPERLIBRARY_AWAY_REMOTE_SESSIONS;
  }
  if (process.platform === "darwin") {
    return join(homedir(), "Library", "Application Support", "PaperLibrary", "away-remote-sessions.jsonl");
  }
  const dataHome = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share");
  return join(dataHome, "PaperLibrary", "away-remote-sessions.jsonl");
}

/**
 * Render validated sittings as JSONL.
 *
 * Anything that is not a well-formed session for this device is dropped rather than written: the
 * desktop renders these, and a malformed row there looks like a bug in the reader.
 */
export function buildSessionLines(sessions) {
  if (!Array.isArray(sessions)) {
    return [];
  }
  const lines = [];
  for (const session of sessions) {
    if (!session || typeof session !== "object") continue;
    const { sessionId, bookKey, startedAt, endedAt } = session;
    if (typeof sessionId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(sessionId)) continue;
    if (typeof bookKey !== "string" || !bookKey) continue;
    const started = Date.parse(startedAt);
    const ended = Date.parse(endedAt);
    if (!Number.isFinite(started) || !Number.isFinite(ended) || ended < started) continue;
    if (session.device !== "away") continue;

    const number = (value, fallback) =>
      typeof value === "number" && Number.isFinite(value) ? value : fallback;
    lines.push(JSON.stringify({
      schema: SESSION_SCHEMA,
      sessionId,
      bookKey,
      device: "away",
      startedAt: new Date(started).toISOString(),
      endedAt: new Date(ended).toISOString(),
      startSpine: Math.max(0, Math.round(number(session.startSpine, 0))),
      endSpine: Math.max(0, Math.round(number(session.endSpine, 0))),
      spineCount: Math.max(0, Math.round(number(session.spineCount, 0))),
      startFraction: number(session.startFraction, -1),
      endFraction: number(session.endFraction, -1),
      // Never more reading than the clock allows, whatever the stored record claims.
      activeSeconds: Math.min(
        Math.max(0, Math.round(number(session.activeSeconds, 0))),
        Math.round((ended - started) / 1000) + 1,
      ),
      advances: Math.max(0, Math.round(number(session.advances, 0))),
      jumps: Math.max(0, Math.round(number(session.jumps, 0))),
      partial: session.partial === true,
    }));
  }
  return lines;
}

const fileText = (lines) => (lines.length ? `${lines.join("\n")}\n` : "");

/** True when the file already holds exactly these sittings, so the pull has nothing to write or log. */
export async function alreadyWritten(outputPath, lines) {
  return (await readFile(outputPath, "utf8").catch(() => null)) === fileText(lines);
}

/** Replace the file in one step, so a reader never sees a half-written history. */
export async function atomicWriteLines(outputPath, lines) {
  // A unique name, so two overlapping pulls cannot write into one temporary file, and the folder
  // made first, so a first run on a fresh Mac does not fail before PaperLibrary has created it.
  await mkdir(dirname(outputPath), { recursive: true, mode: 0o700 });
  const temporary = `${outputPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, fileText(lines), { mode: 0o600 });
    await rename(temporary, outputPath);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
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

function outputArgument(argv) {
  const index = argv.indexOf("--output");
  if (index < 0) {
    return defaultOutputPath();
  }
  if (!argv[index + 1]) {
    throw new Error("--output needs a path");
  }
  return argv[index + 1];
}

async function main() {
  const output = outputArgument(process.argv.slice(2));
  const sessions = await readPrivateJson(SESSIONS, []);
  const lines = buildSessionLines(sessions);
  if (await alreadyWritten(output, lines)) return;
  await atomicWriteLines(output, lines);
  await access(output, constants.R_OK);
  console.log(`Pulled ${lines.length} Away session(s) to ${output}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`Could not pull Away sessions: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
