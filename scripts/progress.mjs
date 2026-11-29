/**
 * Turning an Apple Books position into a percentage.
 *
 * Books stores two things about where you are: ZREADINGPROGRESS in its library database, and a
 * CFI in its annotation database. The first is empty for all but a handful of titles — 152 of 155
 * on this machine — so a shelf that trusts it reports "—" for books that are most of the way
 * read. The CFI is reliably there, and it names a spine document.
 *
 * Pure functions, no filesystem, so the arithmetic is testable without Apple Books installed.
 */

/**
 * The spine index a CFI points into.
 *
 * The step before the `!` indirection indexes the spine's children, and CFI steps count in twos
 * from two — so `/6/40[c12]` is the twentieth itemref, index 19.
 */
export function spineFromCfi(cfi) {
  const m = /^epubcfi\(\/6\/(\d+)/.exec(cfi ?? "");
  return m ? Math.max(0, Math.floor(Number(m[1]) / 2) - 1) : 0;
}

/**
 * How far through a book a spine index is, weighted by how much text each document holds.
 *
 * Counting spine items instead gets this badly wrong on real books. The Dawn of Everything has 22
 * items, of which the last two are 500KB of notes and bibliography. Stopping at the end of the
 * final chapter is item 19: item-counting calls that 91%, length calls it 69%. The lower number is
 * the true one — the reader has not read, and will not read, the bibliography.
 *
 * Counts through the END of the document BEFORE the one being read. The reader is somewhere inside
 * the current document and claiming all of it is the optimistic half of the error, which on a
 * 218KB chapter is 11% of the book.
 *
 * @param {number} spineIndex 0-based spine position.
 * @param {number[]} sizes byte size of each spine document, in spine order.
 * @returns {number} 0..1, or NaN when the sizes are unknown — so callers show "—" rather than a
 *   confident wrong number.
 */
export function progressFromSpine(spineIndex, sizes) {
  if (!Array.isArray(sizes) || sizes.length === 0 || !Number.isFinite(spineIndex)) return NaN;
  const total = sizes.reduce((sum, n) => sum + Math.max(0, Number(n) || 0), 0);
  if (total <= 0) return NaN;
  const capped = Math.min(Math.max(0, spineIndex), sizes.length - 1);
  let read = 0;
  for (let i = 0; i < capped; i += 1) read += Math.max(0, Number(sizes[i]) || 0);
  return read / total;
}
