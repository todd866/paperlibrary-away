/**
 * Book font sizes that ignore the reader's text-size control, rewritten so they follow it.
 *
 * The size control scales the root element. Anything the publisher sized relatively (em, %, rem)
 * follows; anything sized absolutely does not. CSS keywords (`small`, `x-small`) resolve against
 * the browser's default size, not the parent's, so a stylesheet that sets `p { font-size: small }`
 * — Random House does exactly this on every paragraph — leaves A− and A+ doing nothing. px and pt
 * are just as deaf. Each becomes the rem it renders as at the default size, so the book looks
 * the same at 100% and scales with everything else at every other step.
 */

// The CSS absolute-size table at a 16px medium (CSS Fonts 4, §2.5).
const KEYWORD_REM: Record<string, number> = {
  "xx-small": 0.5625, "x-small": 0.625, small: 0.8125, medium: 1,
  large: 1.125, "x-large": 1.5, "xx-large": 2, "xxx-large": 3,
};

/** The rem equivalent of an absolute font-size, or null when @param value already scales. */
export function remFor(value: string): string | null {
  const v = value.trim().toLowerCase();
  if (v in KEYWORD_REM) return `${KEYWORD_REM[v]}rem`;
  const m = /^(-?\d*\.?\d+)(px|pt)$/.exec(v);
  if (!m) return null;
  const n = Number(m[1]);
  const rem = m[2] === "px" ? n / 16 : n / 12;
  return `${Number(rem.toFixed(4))}rem`;
}

/** Rewrite absolute font sizes in every readable stylesheet and inline style of @param doc. */
export function scaleAbsoluteFontSizes(doc: Document) {
  const walk = (rules: CSSRuleList) => {
    for (const rule of Array.from(rules)) {
      const style = (rule as CSSStyleRule).style;
      if (style?.fontSize) {
        const rem = remFor(style.fontSize);
        if (rem) style.setProperty("font-size", rem, style.getPropertyPriority("font-size"));
      }
      // @media and @supports blocks hold their own rules.
      const nested = (rule as CSSGroupingRule).cssRules;
      if (nested) walk(nested);
    }
  };
  for (const sheet of Array.from(doc.styleSheets)) {
    // Our own theme sheet, and any sheet the browser will not let us read, are left alone.
    if ((sheet.ownerNode as Element | null)?.id === "away-theme") continue;
    let rules: CSSRuleList;
    try { rules = sheet.cssRules; } catch { continue; }
    walk(rules);
  }
  for (const el of Array.from(doc.querySelectorAll<HTMLElement>("[style*='font-size']"))) {
    const rem = remFor(el.style.fontSize);
    if (rem) el.style.setProperty("font-size", rem, el.style.getPropertyPriority("font-size"));
  }
}
