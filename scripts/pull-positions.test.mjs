import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { alreadyWritten, atomicWriteJson, buildSidecar, identityKey, knownBooks, SIDECAR_SCHEMA } from "./pull-positions.mjs";

test("buildSidecar keeps only validated non-secret locator metadata", () => {
  const sidecar = buildSidecar(
    [
      {
        id: "book-one",
        title: "A Game of Thrones",
        author: "must not cross the boundary",
        path: "books/private.epub",
        sourcePathKey: "A".repeat(40),
        sourceNameKey: "A_Game_Of_Thrones.epub",
      },
      { id: "invalid", title: "Invalid" },
      { id: "localTime", title: "Local time" },
    ],
    {
      "book-one": { spine: 36, fraction: 0.42, cfi: "epubcfi(/6/74!/4/2[c12]/46/1:229)", ts: "2026-07-27T07:59:31Z" },
      invalid: { spine: -1, fraction: 4, ts: "nope" },
      localTime: { spine: 1, fraction: 0.2, ts: "2026-07-27T07:59:31" },
    },
    new Date("2026-07-27T08:00:00Z"),
  );

  assert.equal(sidecar.schema, SIDECAR_SCHEMA);
  assert.equal(Object.keys(sidecar.books).length, 1);
  assert.deepEqual(sidecar.books["book-one"], {
    bookId: "book-one",
    titleKey: "agameofthrones",
    pathKey: "a".repeat(40),
    basenameKey: "agameofthronesepub",
    locator: { spine: 36, fraction: 0.42, cfi: "epubcfi(/6/74!/4/2[c12]/46/1:229)", ts: "2026-07-27T07:59:31.000Z" },
  });
  assert.equal(JSON.stringify(sidecar).includes("must not cross"), false);
  assert.equal(JSON.stringify(sidecar).includes("private-cfi"), false);
  assert.equal(JSON.stringify(sidecar).includes("books/private"), false);
});

test("identityKey matches punctuation and case variants", () => {
  assert.equal(identityKey("A Game_of Thrones!"), identityKey("a game of thrones"));
});

test("atomicWriteJson replaces a complete owner-only file", async () => {
  const directory = await mkdtemp(join(tmpdir(), "away-pull-test-"));
  const output = join(directory, "positions.json");
  try {
    await atomicWriteJson(output, { version: 1 });
    await atomicWriteJson(output, { version: 2, complete: true });

    assert.deepEqual(JSON.parse(await readFile(output, "utf8")), { version: 2, complete: true });
    assert.equal((await stat(output)).mode & 0o777, 0o600);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("an unchanged pull is recognised whatever its time, and any change is not", async () => {
  const directory = await mkdtemp(join(tmpdir(), "away-pull-test-"));
  const output = join(directory, "positions.json");
  const at = (fraction, time) => buildSidecar([{ id: "book", title: "Red Mars" }],
    { book: { spine: 3, fraction, ts: "2026-12-22T06:00:00Z" } }, new Date(time));
  try {
    assert.equal(await alreadyWritten(output, at(0.5, "2026-12-22T06:00:00Z")), false);
    await atomicWriteJson(output, at(0.5, "2026-12-22T06:00:00Z"));
    assert.equal(await alreadyWritten(output, at(0.5, "2026-12-22T06:00:30Z")), true);
    assert.equal(await alreadyWritten(output, at(0.6, "2026-12-22T06:00:30Z")), false);
    await writeFile(output, "{ half a file");
    assert.equal(await alreadyWritten(output, at(0.5, "2026-12-22T06:00:30Z")), false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a position read in a book that has left the shelf still reaches the Mac", () => {
  const shelf = [{ id: "on-shelf", title: "Platoon Leader" }];
  const shelved = [
    { id: "left-shelf", title: "Red Mars", sourcePathKey: "b".repeat(40), sourceNameKey: "Red_Mars.epub" },
    { id: "on-shelf", title: "Stale title" },
  ];
  const positions = {
    "on-shelf": { spine: 3, fraction: 0.5, ts: "2026-10-29T09:00:00Z" },
    "left-shelf": { spine: 8, fraction: 0.25, ts: "2026-10-29T10:00:00Z" },
  };
  const sidecar = buildSidecar(knownBooks(shelf, shelved), positions);
  assert.deepEqual(Object.keys(sidecar.books).sort(), ["left-shelf", "on-shelf"]);
  assert.equal(sidecar.books["left-shelf"].pathKey, "b".repeat(40));
  // The current shelf names the book where both do.
  assert.equal(sidecar.books["on-shelf"].titleKey, "platoonleader");
});

test("a malformed CFI is dropped but the place still travels", () => {
  const sidecar = buildSidecar(
    [{ id: "b", title: "B" }],
    { b: { spine: 2, fraction: 0.5, cfi: "javascript:alert(1)", ts: "2026-10-29T09:00:00Z" } },
  );
  assert.deepEqual(sidecar.books.b.locator, { spine: 2, fraction: 0.5, ts: "2026-10-29T09:00:00.000Z" });
});
