// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { remFor, scaleAbsoluteFontSizes } from "../lib/fontsize";

describe("remFor", () => {
  it("turns keywords, px and pt into the rem they render as at 16px", () => {
    expect(remFor("small")).toBe("0.8125rem");
    expect(remFor(" X-Small ")).toBe("0.625rem");
    expect(remFor("medium")).toBe("1rem");
    expect(remFor("18px")).toBe("1.125rem");
    expect(remFor("9pt")).toBe("0.75rem");
  });
  it("leaves sizes that already scale alone", () => {
    for (const v of ["1em", "90%", "1.2rem", "smaller", "larger", "inherit", "calc(1em + 2px)"]) {
      expect(remFor(v)).toBeNull();
    }
  });
});

describe("scaleAbsoluteFontSizes", () => {
  it("rewrites inline absolute sizes", () => {
    const doc = document.implementation.createHTMLDocument("t");
    doc.body.innerHTML = `<p style="font-size: small">a</p><p style="font-size: 1.1em">b</p>`;
    scaleAbsoluteFontSizes(doc);
    const [a, b] = Array.from(doc.querySelectorAll("p"));
    expect(a.style.fontSize).toBe("0.8125rem");
    expect(b.style.fontSize).toBe("1.1em");
  });
});
