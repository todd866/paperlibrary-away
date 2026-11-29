/**
 * Margin notes: things a nonfiction book names but never shows, each with a picture or a map.
 * Written on the Mac by scripts/annotate.mjs; anchored by an exact phrase in one spine item.
 */
export type Note = {
  id: string;
  spine: number;
  anchor: string;
  kind: string;
  label: string;
  note: string;
  source: string;
  credit: string | null;
  image: string | null;
  map: string | null;
};

export const notesUrl = (id: string, version: string) => `/api/notes/${id}?v=${encodeURIComponent(version)}`;
export const notePictureUrl = (bookId: string, name: string) => `/api/notes/${bookId}/${name}`;

export async function loadNotes(bookId: string, version: string | null): Promise<Note[]> {
  if (!version) return [];
  try {
    const response = await fetch(notesUrl(bookId, version));
    if (!response.ok) return [];
    const { notes } = await response.json() as { notes?: Note[] };
    return Array.isArray(notes) ? notes : [];
  } catch {
    return []; // no notes is a plain book, never a broken one
  }
}

/** The same folding the annotator applied to the chapter text: quotes, dashes, whitespace. */
function fold(c: string): string {
  if (c === "‘" || c === "’") return "'";
  if (c === "“" || c === "”") return '"';
  if (c === "–" || c === "—") return "-";
  return /\s/.test(c) ? " " : c;
}

/**
 * Underline each note's anchor in one rendered chapter. The anchor can cross element boundaries
 * ("<i>Brooklyn</i> Polytechnic"), so the chapter's text is folded into one string with a map back
 * to (text node, offset), and each node's share of a match is wrapped separately.
 */
export function markNotes(doc: Document, notes: Note[]): void {
  if (!notes.length || !doc.body || doc.body.dataset.awayNotes) return;
  doc.body.dataset.awayNotes = "1";
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  let text = "";
  const origin: [number, number][] = [];
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    const index = nodes.push(node) - 1;
    const value = node.data;
    for (let i = 0; i < value.length; i += 1) {
      const c = fold(value[i]);
      if (c === " " && (text.length === 0 || text.endsWith(" "))) continue;
      text += c;
      origin.push([index, i]);
    }
  }
  const wraps: { node: number; from: number; to: number; id: string }[] = [];
  for (const note of notes) {
    const at = text.indexOf(note.anchor);
    if (at < 0) continue;
    const end = at + note.anchor.length - 1;
    let [nodeIndex, from] = origin[at];
    const [lastNode, lastOffset] = origin[end];
    for (let n = nodeIndex; n <= lastNode; n += 1) {
      const to = n === lastNode ? lastOffset + 1 : nodes[n].data.length;
      if (to > from) wraps.push({ node: n, from, to, id: note.id });
      from = 0;
    }
  }
  // Right to left within each node, so splitting never shifts an offset still to be used.
  wraps.sort((a, b) => a.node - b.node || b.from - a.from);
  for (const w of wraps) {
    const node = nodes[w.node];
    const tail = node.splitText(w.from);
    tail.splitText(w.to - w.from);
    const span = doc.createElement("span");
    span.className = "away-note";
    span.dataset.note = w.id;
    tail.parentNode?.replaceChild(span, tail);
    span.appendChild(tail);
  }
}
