// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { markNotes, type Note } from "../lib/notes";

const note = (id: string, anchor: string): Note => ({
  id, anchor, spine: 0, kind: "place", label: id, note: "", source: "", credit: null, image: null, map: null,
});

function chapter(html: string): Document {
  const doc = document.implementation.createHTMLDocument("t");
  doc.body.innerHTML = html;
  return doc;
}

const marked = (doc: Document) => [...doc.querySelectorAll(".away-note")].map((s) => [s.getAttribute("data-note"), s.textContent]);

describe("markNotes", () => {
  it("wraps the first occurrence only, leaving the text intact", () => {
    const doc = chapter("<p>Near Bong Son we waited. Bong Son again.</p>");
    markNotes(doc, [note("a", "Bong Son")]);
    expect(marked(doc)).toEqual([["a", "Bong Son"]]);
    expect(doc.body.textContent).toBe("Near Bong Son we waited. Bong Son again.");
  });

  it("matches across element boundaries, curly quotes and runs of whitespace", () => {
    const doc = chapter("<p>He studied at <i>Brooklyn</i>\n   Polytechnic and read “The Times”.</p>");
    markNotes(doc, [note("b", "Brooklyn Polytechnic"), note("t", '"The Times"')]);
    expect(marked(doc)).toEqual([["b", "Brooklyn"], ["b", "\n   Polytechnic"], ["t", "“The Times”"]]);
  });

  it("handles two anchors in one text node and skips missing ones", () => {
    const doc = chapter("<p>From Qui Nhon to Tuy Hoa along Highway 1.</p>");
    markNotes(doc, [note("q", "Qui Nhon"), note("x", "Pleiku"), note("t", "Tuy Hoa")]);
    expect(marked(doc)).toEqual([["q", "Qui Nhon"], ["t", "Tuy Hoa"]]);
    expect(doc.body.textContent).toBe("From Qui Nhon to Tuy Hoa along Highway 1.");
  });

  it("does not mark a chapter twice when the content hook fires again", () => {
    const doc = chapter("<p>The Triborough Bridge.</p>");
    markNotes(doc, [note("tb", "Triborough Bridge")]);
    markNotes(doc, [note("tb", "Triborough Bridge")]);
    expect(marked(doc)).toHaveLength(1);
  });
});
