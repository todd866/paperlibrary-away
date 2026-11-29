import assert from "node:assert/strict";
import test from "node:test";

import { progressFromSpine, spineFromCfi } from "./progress.mjs";

test("spineFromCfi reads the spine step, counting in twos from two", () => {
  assert.equal(spineFromCfi("epubcfi(/6/40[c12]!/4/2[c12]/42/1,:289,:290)"), 19);
  assert.equal(spineFromCfi("epubcfi(/6/2[cover]!/4/2)"), 0);
  assert.equal(spineFromCfi("epubcfi(/6/82[notes]!/4/44/2/2/1,:0,:1)"), 40);
});

test("a CFI we cannot parse yields the start, never a wrong position", () => {
  assert.equal(spineFromCfi(""), 0);
  assert.equal(spineFromCfi(null), 0);
  assert.equal(spineFromCfi("not-a-cfi"), 0);
});

// The case that motivated this. The Dawn of Everything's last two spine items are 327KB of notes
// and 189KB of bibliography. Item-counting says finishing chapter 12 is 91% of the book; it is
// not, because half a megabyte of back matter is not reading anyone does.
test("back matter does not count as read", () => {
  const sizes = [
    800, 2100, 900, 2500, 3800, 3300, 3100, 4900,          // front matter
    66300, 131600, 108700, 113700, 116800, 101100, 68100,  // c01-c07
    137800, 79300, 218300, 134000, 86000,                  // c08-c12
    327500, 188600,                                        // notes, bibliography
  ];
  const weighted = progressFromSpine(19, sizes);
  assert.ok(weighted > 0.66 && weighted < 0.71, `expected ~0.68, got ${weighted}`);

  const byItemCount = (19 + 1) / sizes.length;
  assert.ok(byItemCount > 0.9, "the naive figure this replaces");
});

// The reader is somewhere inside the current document, not at its end. On a 218KB chapter the
// difference between those two readings is 11% of the book.
test("the document being read is not counted as finished", () => {
  const sizes = [100, 100, 100, 100];
  assert.equal(progressFromSpine(0, sizes), 0);
  assert.equal(progressFromSpine(2, sizes), 0.5);
  assert.equal(progressFromSpine(3, sizes), 0.75);
});

// A book we cannot measure must report nothing rather than a confident zero: the shelf renders
// NaN as "—", which is true, and 0 as "0%", which is a claim.
test("unknown sizes yield NaN rather than zero", () => {
  assert.ok(Number.isNaN(progressFromSpine(5, [])));
  assert.ok(Number.isNaN(progressFromSpine(5, null)));
  assert.ok(Number.isNaN(progressFromSpine(5, [0, 0, 0])));
  assert.ok(Number.isNaN(progressFromSpine(NaN, [10, 20])));
});

// A CFI can outlive the edition it was recorded against.
test("a spine index past the end clamps instead of exceeding one", () => {
  const result = progressFromSpine(999, [100, 100]);
  assert.ok(result <= 1 && result >= 0, `expected a fraction, got ${result}`);
  assert.equal(result, 0.5);
});

test("a negative spine index is treated as the start", () => {
  assert.equal(progressFromSpine(-5, [100, 100]), 0);
});
