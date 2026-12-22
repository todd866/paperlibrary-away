import assert from "node:assert/strict";
import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { alreadyWritten, atomicWriteLines, buildSessionLines } from "./pull-sessions.mjs";

function session(overrides = {}) {
  return {
    schema: "paperlibrary.reading_session.v1",
    sessionId: "s1",
    bookKey: "redmars",
    device: "away",
    startedAt: "2026-08-06T02:00:00.000Z",
    endedAt: "2026-08-06T02:30:00.000Z",
    startSpine: 3,
    endSpine: 6,
    spineCount: 40,
    startFraction: 0.1,
    endFraction: 0.2,
    activeSeconds: 1500,
    advances: 90,
    jumps: 1,
    partial: false,
    ...overrides,
  };
}

test("a well-formed sitting is written as one JSONL row", () => {
  const lines = buildSessionLines([session()]);
  assert.equal(lines.length, 1);
  const parsed = JSON.parse(lines[0]);
  assert.equal(parsed.sessionId, "s1");
  assert.equal(parsed.device, "away");
  assert.equal(parsed.activeSeconds, 1500);
});

// The desktop renders these rows, so a malformed one looks like a bug in the reader.
test("anything malformed is dropped rather than written", () => {
  assert.equal(buildSessionLines(null).length, 0);
  assert.equal(buildSessionLines([null, "s", 3]).length, 0);
  assert.equal(buildSessionLines([session({ sessionId: "" })]).length, 0);
  assert.equal(buildSessionLines([session({ sessionId: "../etc/passwd" })]).length, 0);
  assert.equal(buildSessionLines([session({ bookKey: "" })]).length, 0);
  assert.equal(buildSessionLines([session({ startedAt: "nope" })]).length, 0);
  assert.equal(buildSessionLines([session({ endedAt: "2026-08-06T01:00:00.000Z" })]).length, 0);
});

// This file speaks only for the phone. A row claiming to be desktop reading would be counted
// twice, since the desktop derives its own sittings from its own log.
test("a record claiming another device is refused", () => {
  assert.equal(buildSessionLines([session({ device: "desktop" })]).length, 0);
});

test("active time can never exceed the elapsed span", () => {
  const [line] = buildSessionLines([session({ activeSeconds: 999999 })]);
  assert.ok(JSON.parse(line).activeSeconds <= 1801);
});

test("an unknown fraction stays negative rather than becoming zero", () => {
  const [line] = buildSessionLines([session({ startFraction: undefined })]);
  assert.equal(JSON.parse(line).startFraction, -1);
});

// The desktop may read while a pull is running.
test("the file is replaced whole and owner-only", async () => {
  const dir = await mkdtemp(join(tmpdir(), "away-sessions-"));
  const out = join(dir, "away-remote-sessions.jsonl");

  await atomicWriteLines(out, buildSessionLines([session(), session({ sessionId: "s2" })]));
  const text = await readFile(out, "utf8");
  assert.equal(text.trimEnd().split("\n").length, 2);
  assert.equal((await stat(out)).mode & 0o777, 0o600);

  // An empty pull must truncate rather than leave yesterday's history in place.
  await atomicWriteLines(out, []);
  assert.equal(await readFile(out, "utf8"), "");
});

test("sittings already on the Mac are recognised, and a new one is not", async () => {
  const directory = await mkdtemp(join(tmpdir(), "away-sessions-test-"));
  const output = join(directory, "sessions.jsonl");
  const one = buildSessionLines([session()]);
  assert.equal(await alreadyWritten(output, []), false, "a missing file is written once, even when empty");
  await atomicWriteLines(output, one);
  assert.equal(await alreadyWritten(output, one), true);
  assert.equal(await alreadyWritten(output, buildSessionLines([session(), session({ sessionId: "s2" })])), false);
});
