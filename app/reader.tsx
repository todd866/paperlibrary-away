"use client";

import ePub from "epubjs";
import { useCallback, useEffect, useRef, useState } from "react";
import { adoptIfNewer, flushOutbox, loadLocator, queueSittings, saveLocator } from "@/lib/store";
import { SessionTracker } from "@/lib/sessiontracker";
import { bookFraction } from "@/lib/sessions";
import type { Locator } from "@/lib/library";
import { scaleAbsoluteFontSizes } from "@/lib/fontsize";
import { loadNotes, markNotes, notePictureUrl, type Note } from "@/lib/notes";

type Book = {
  id: string;
  title: string;
  author: string;
  contentVersion: string | null;
  notesVersion?: string | null;
  locator: Locator | null;
};

const FONT_STEPS = [88, 100, 115, 132, 152];

/**
 * The reader.
 *
 * epub.js paginates into columns and gives us a spine index and a fraction through it, which
 * is exactly the portable locator both ends agree on — no pixel offset ever crosses a device
 * boundary, because a pixel means something different on every screen.
 */
export default function Reader({ book, onClose }: { book: Book; onClose: () => void }) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const renditionRef = useRef<any>(null);
  const checkpointRef = useRef<((reason: string) => Promise<void>) | null>(null);
  const lastPersistedLocationRef = useRef<string | null>(null);
  const lastTimestampMsRef = useRef(0);
  const recordSequenceRef = useRef(0);
  const flushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // One tracker per opening of a book. Its id is the sitting's identity on both ends.
  const trackerRef = useRef<SessionTracker | null>(null);
  // False while the saved place is being restored. A checkpoint taken mid-restore (the phone
  // locked during a fractional seek) would save an intermediate page as the newest position.
  const restoredRef = useRef(false);
  // Each spine document's size, for the whole-book fraction a sitting reports.
  const spineSizesRef = useRef<number[]>([]);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [chrome, setChrome] = useState(false);
  const [toc, setToc] = useState<{ label: string; href: string }[]>([]);
  const [fontStep, setFontStep] = useState(() => {
    if (typeof window === "undefined") return 1;
    const saved = Number(window.localStorage.getItem("away.font") ?? 1);
    return Number.isInteger(saved) ? Math.min(FONT_STEPS.length - 1, Math.max(0, saved)) : 1;
  });
  const [light, setLight] = useState(() =>
    typeof window !== "undefined" && window.localStorage.getItem("away.theme") === "light");
  const [progress, setProgress] = useState(0);
  // Margin notes, by spine index for the content hook and by id for a tap.
  const notesRef = useRef<{ bySpine: Map<number, Note[]>; byId: Map<string, Note> }>({ bySpine: new Map(), byId: new Map() });
  const [openNote, setOpenNote] = useState<Note | null>(null);
  // The content hook outlives each render, so it reads the current theme from here.
  const themeRef = useRef(false);
  const fontRef = useRef(fontStep);
  // Someone who has asked the system for less motion has asked this too.
  const motion = typeof window !== "undefined" && !window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  useEffect(() => {
    themeRef.current = light;
    fontRef.current = fontStep;
    document.documentElement.dataset.theme = light ? "light" : "dark";
    localStorage.setItem("away.theme", light ? "light" : "dark");
  }, [light, fontStep]);

  useEffect(() => {
    let cancelled = false;
    let rendition: any;
    restoredRef.current = false;
    lastPersistedLocationRef.current = null;
    lastTimestampMsRef.current = 0;
    recordSequenceRef.current = 0;

    (async () => {
      try {
        // Fetch the bytes ourselves rather than handing epub.js the URL. Given a URL it sniffs
        // for a `.epub` extension to decide whether the target is a packaged book or an unpacked
        // directory; `/api/book/<id>` has no extension, so it silently assumed a directory and
        // went looking for `META-INF/container.xml` underneath it, which 404s and then hangs
        // with no error to show the reader.
        //
        // The service worker answers this fetch from its cache once the book has been downloaded
        // once, so on a plane it never leaves the device.
        const version = book.contentVersion ? `?v=${encodeURIComponent(book.contentVersion)}` : "";
        const response = await fetch(`/api/book/${book.id}${version}`);
        if (!response.ok) {
          throw new Error(response.status === 401 ? "Session expired — reconnect once to download this." : "Could not fetch this book.");
        }
        const bytes = await response.arrayBuffer();
        if (cancelled) return;
        const epub = ePub(bytes);

        await epub.opened;
        if (cancelled) return;
        // Publishers' XHTML often writes SVG with a namespace prefix (`<svg:svg><svg:image>`),
        // typically the full-page cover. epub.js loads a chapter named .html as HTML, whose
        // parser has no namespace prefixes, so the cover becomes an inert unknown element and
        // the book opens on a blank page. Unprefixed, the HTML parser builds real SVG from it.
        // Registered only once the book is open: epub.js adds its own resource-substitution hook
        // during open(), and that one rebuilds section.output from the original markup, so a
        // rewrite registered before it is silently discarded.
        epub.spine.hooks.serialize.register((_output: string, section: any) => {
          section.output = String(section.output ?? "").replace(/<(\/?)svg:/g, "<$1");
        });
        rendition = epub.renderTo(hostRef.current!, {
          width: "100%",
          height: "100%",
          spread: "none",
          flow: "paginated",
          allowScriptedContent: false,
        });
        renditionRef.current = rendition;
        // Fires for each chapter as it is rendered, including ones opened later.
        const notes = await loadNotes(book.id, book.notesVersion ?? null);
        if (cancelled) return;
        notesRef.current = {
          bySpine: notes.reduce((m, n) => m.set(n.spine, [...(m.get(n.spine) ?? []), n]), new Map<number, Note[]>()),
          byId: new Map(notes.map((n) => [n.id, n])),
        };
        rendition.hooks.content.register((contents: any) => {
          if (contents.document) scaleAbsoluteFontSizes(contents.document);
          injectInto(contents, themeCss(themeRef.current, FONT_STEPS[fontRef.current]));
          const spineNotes = notesRef.current.bySpine.get(contents.sectionIndex);
          if (spineNotes && contents.document) markNotes(contents.document, spineNotes);
        });
        applyTheme(rendition, light, FONT_STEPS[fontStep]);

        const start = await adoptIfNewer(book.id, book.locator);
        if (start) {
          const restoredTimestamp = Date.parse(start.ts);
          if (Number.isFinite(restoredTimestamp)) {
            lastTimestampMsRef.current = restoredTimestamp;
          }
        }
        await epub.ready;
        if (cancelled) return;

        const nav = await epub.loaded.navigation;
        setToc((nav.toc ?? []).map((item: any) => ({ label: String(item.label ?? "").trim(), href: item.href })));

        const spineItems: any[] = (epub.spine as any)?.spineItems ?? [];
        // Uncompressed entry sizes, read from the zip directory without inflating anything: the
        // same weights the desktop takes from the same EPUB.
        spineSizesRef.current = spineItems.map((item) => {
          const entry = (epub as any).archive?.zip?.file(decodeURIComponent(String(item.url ?? "").replace(/^\//, "")));
          return Number(entry?._data?.uncompressedSize ?? NaN);
        });
        if (spineSizesRef.current.some((size) => !Number.isFinite(size))) spineSizesRef.current = [];
        // One sitting begins here. The id is minted per opening, so a book opened twice on one
        // flight is two sittings -- which is what it was.
        trackerRef.current = new SessionTracker(
          crypto.randomUUID().replace(/-/g, "").slice(0, 32),
          book.title,
          spineItems.length,
        );
        if (start?.cfi && spineItems[start.spine]) {
          // An exact place: this lands on the word rather than the paragraph, including places
          // that came from Apple Books or the Mac.
          //
          // Never hand epub.js a CFI it cannot read: display() then throws inside its own promise
          // chain and never settles, and the book hangs unopened. Open the chapter by address,
          // which cannot fail that way, turn the CFI into one this copy can read (see nativeCfi),
          // and only then go to it.
          await rendition.display(spineItems[start.spine].href);
          const native = nativeCfi(rendition, start.spine, start.cfi);
          if (native) {
            await rendition.display(native);
            await showTarget(rendition, start.spine, native);
          } else if (start.fraction > 0.01) {
            // A repacked EPUB can invalidate an old CFI. The portable fallback must still land
            // within the chapter instead of silently dropping to its first page.
            await seekWithinChapter(rendition, start.fraction);
          }
        } else if (start && spineItems[start.spine]) {
          await rendition.display(spineItems[start.spine].href);
          if (start.fraction > 0.01) {
            // Columns exist only after the first paint, so nudge within the chapter afterwards.
            await seekWithinChapter(rendition, start.fraction);
          }
        } else {
          await rendition.display();
        }
        if (!cancelled) {
          const initialLocation = rendition.currentLocation();
          lastPersistedLocationRef.current = locationKey(initialLocation, rendition);
          setProgress(chapterFraction(rendition, initialLocation));
          restoredRef.current = true;
          setReady(true);
        }
      } catch (e) {
        if (!cancelled) setFailed(e instanceof Error ? e.message : "This book would not open.");
      }
    })();

    return () => {
      cancelled = true;
      // Capture synchronously before destroying epub.js. IndexedDB + keepalive continue as a
      // best-effort tail after the component itself has gone away.
      const finalCheckpoint = checkpointRef.current?.("unmount");
      if (finalCheckpoint) {
        void finalCheckpoint.finally(() => {
          void flushOutbox("unmount");
        });
      }
      if (flushTimerRef.current) {
        clearTimeout(flushTimerRef.current);
        flushTimerRef.current = null;
      }
      try { rendition?.destroy(); } catch { /* teardown races the async open; nothing to salvage */ }
      if (renditionRef.current === rendition) {
        renditionRef.current = null;
      }
    };
    // Intentionally opens once: font and theme changes are applied in place, not by reopening.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [book.id]);

  const record = useCallback(async (reason: string) => {
    const rendition = renditionRef.current;
    if (!rendition || !restoredRef.current) return;
    const location = rendition.currentLocation();
    if (!location?.start) return;
    const spine = location.start.index ?? 0;
    const fraction = chapterFraction(rendition, location);
    const key = locationKey(location, rendition);
    if (key && key === lastPersistedLocationRef.current) {
      return;
    }
    const sequence = ++recordSequenceRef.current;
    setProgress(fraction);
    // Record the CFI too: it is what makes the next resume exact, here or on the Mac.
    const cfi = portableCfi(rendition, spine, location.start.cfi);
    // Always advance past the restored timestamp. This preserves genuine movement when another
    // device's wall clock is slightly ahead, and also orders two callbacks in the same millisecond.
    const timestampMs = Math.max(Date.now(), lastTimestampMsRef.current + 1);
    lastTimestampMsRef.current = timestampMs;
    let saved = await saveLocator(book.id, {
      spine,
      fraction,
      cfi,
      ts: new Date(timestampMs).toISOString(),
    });
    if (!saved) {
      // A server ACK can install a newer cross-device timestamp while this book is open. Retry
      // this genuine latest movement just past that timestamp, but never resurrect an older
      // callback after the reader has moved again.
      const current = await loadLocator(book.id);
      if (
        sequence !== recordSequenceRef.current
        || locationKey(rendition.currentLocation(), rendition) !== key
      ) {
        return;
      }
      const currentTimestamp = current ? Date.parse(current.ts) : 0;
      const retryTimestampMs = Math.max(
        Date.now(),
        lastTimestampMsRef.current + 1,
        Number.isFinite(currentTimestamp) ? currentTimestamp + 1 : 0,
      );
      lastTimestampMsRef.current = retryTimestampMs;
      saved = await saveLocator(book.id, {
        spine,
        fraction,
        cfi,
        ts: new Date(retryTimestampMs).toISOString(),
      });
    }
    if (!saved) return;
    lastPersistedLocationRef.current = key;
    const tracker = trackerRef.current;
    if (tracker) {
      // Sittings carry a whole-book fraction; `fraction` is the page within this chapter.
      tracker.record(spine, bookFraction(spineSizesRef.current, spine, fraction));
      // Queued with every page, like the place itself, so a sitting read on a plane survives the
      // book closing before there is signal. The outbox flush below carries it.
      await queueSittings(tracker.sessions()).catch(() => undefined);
    }

    if (reason === "relocated") {
      // Every page is durable immediately, but a short network debounce avoids a burst of
      // overlapping regional writes while someone flicks through several pages.
      if (flushTimerRef.current) clearTimeout(flushTimerRef.current);
      flushTimerRef.current = setTimeout(() => {
        flushTimerRef.current = null;
        void flushOutbox("relocated");
      }, 1_500);
    } else {
      // Sittings drain with the places, so history goes up at the same moments and on every
      // reconnect and retry after.
      void flushOutbox(reason);
    }
  }, [book.id]);
  checkpointRef.current = record;

  useEffect(() => {
    const rendition = renditionRef.current;
    if (!rendition || !ready) return;
    const relocated = () => void record("relocated");
    rendition.on("relocated", relocated);
    return () => rendition.off("relocated", relocated);
  }, [ready, record]);

  useEffect(() => {
    const visibility = () => {
      if (document.visibilityState === "hidden") {
        void record("hidden");
      }
    };
    const pageHide = () => void record("pagehide");
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("pagehide", pageHide);
    return () => {
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("pagehide", pageHide);
    };
  }, [record]);

  const appliedFontRef = useRef(fontStep);
  // The word being read when the size first changed, held across further size changes until the
  // reader turns a page. Re-anchoring on each new first word walks backwards a little every tap.
  const sizeAnchorRef = useRef<string | null>(null);
  useEffect(() => {
    const rendition = renditionRef.current;
    localStorage.setItem("away.font", String(fontStep));
    if (!rendition) return;
    // A size change repaginates the chapter, and epub.js keeps the column number rather than the
    // text: three taps of A+ moved the paragraph being read two pages ahead of the page shown, and
    // that page was then saved as the reader's place. Hold the first word on screen, read from
    // the page itself, and return to it once the text reflows.
    const resized = appliedFontRef.current !== fontStep;
    appliedFontRef.current = fontStep;
    if (resized && restoredRef.current) sizeAnchorRef.current ??= firstVisibleCfi(rendition) ?? null;
    const cfi = resized ? sizeAnchorRef.current : null;
    applyTheme(rendition, light, FONT_STEPS[fontStep]);
    if (!cfi) return;
    // epub.js only widens the chapter to hold its new columns when its resize observer fires, and
    // that observer watches <html>, whose box does not change when text grows. Until it widens,
    // display() clamps the scroll to the old width and stops pages short. Ask each chapter to
    // re-measure, wait until the scrollable width holds still, then go back to the word.
    for (const contents of rendition.getContents() ?? []) {
      try { contents.resizeCheck?.(); } catch { /* chapter gone mid-change */ }
    }
    let cancelled = false;
    let last = -1;
    let still = 0;
    const started = performance.now();
    const settle = () => {
      if (cancelled || renditionRef.current !== rendition) return;
      const width = rendition.manager?.container?.scrollWidth ?? 0;
      still = width === last ? still + 1 : 0;
      last = width;
      if (still >= 3 || performance.now() - started > 1000) {
        void rendition.display(cfi).catch(() => undefined);
        return;
      }
      requestAnimationFrame(settle);
    };
    requestAnimationFrame(settle);
    return () => { cancelled = true; };
  }, [light, fontStep]);

  /**
   * Turn a page with a short directional slide.
   *
   * epub.js swaps the column offset instantly, which reads as a jump-cut. Sliding the page out
   * the way it is going and back in from the far side gives the eye somewhere to follow. It is
   * kept under 200ms in total: a page turn that announces itself is charming twice and tiresome
   * for the rest of the flight.
   */
  const turning = useRef(false);
  const drag = useRef<{ x0: number; y0: number; dx: number; active: boolean; decided: boolean }>({
    x0: 0, y0: 0, dx: 0, active: false, decided: false,
  });

  /** iOS eases like this. Matching it is most of why a web reader feels native or does not. */
  const EASE = "cubic-bezier(0.32, 0.72, 0, 1)";

  function setPage(transform: string, transition: string, opacity = "1") {
    const host = hostRef.current;
    if (!host) return;
    host.style.transition = transition;
    host.style.transform = transform;
    host.style.opacity = opacity;
  }

  /**
   * Turn a page, optionally continuing a drag already in flight.
   *
   * The page leaves the way it is going and the next one arrives from the far side, so the eye
   * has something to follow instead of a jump-cut. Kept brief: a transition that announces
   * itself is charming twice and tiresome for the rest of a flight.
   */
  async function turn(back: boolean, fromDrag = false) {
    const rendition = renditionRef.current;
    if (!rendition || turning.current) return;
    turning.current = true;
    sizeAnchorRef.current = null;
    const width = window.innerWidth;

    try {
      // Swap the content FIRST, while the page is still where the eye last saw it, then slide
      // the new page in from the direction of travel.
      //
      // Doing it the other way — animate out, swap, animate in — leaves a gap with the old page
      // gone and the new one not yet painted, which shows as a blink on every turn. There is no
      // such gap here: something is on screen at every frame.
      await (back ? rendition.prev() : rendition.next());
    } finally {
      if (motion) {
        setPage(`translate3d(${back ? -width : width}px,0,0)`, "none", "1");
        // Two frames: one for the browser to accept the jump, one to start easing from it.
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            setPage("translate3d(0,0,0)", `transform ${fromDrag ? ".28s" : ".32s"} ${EASE}`, "1");
          });
        });
        setTimeout(() => { turning.current = false; }, fromDrag ? 290 : 330);
      } else {
        setPage("translate3d(0,0,0)", "none", "1");
        turning.current = false;
      }
    }
  }

  // Drag to turn. The page tracks the finger, with resistance at the ends so the book feels
  // like it has edges, and commits on release past a short threshold or a quick flick.
  function onPointerDown(event: React.PointerEvent) {
    if (turning.current) return;
    drag.current = { x0: event.clientX, y0: event.clientY, dx: 0, active: true, decided: false };
  }

  function onPointerMove(event: React.PointerEvent) {
    const d = drag.current;
    if (!d.active || turning.current) return;
    const dx = event.clientX - d.x0;
    const dy = event.clientY - d.y0;
    if (!d.decided) {
      if (Math.abs(dx) < 6 && Math.abs(dy) < 6) return;
      // Mostly-vertical means the reader is not turning a page; let the gesture go.
      if (Math.abs(dy) > Math.abs(dx)) { d.active = false; return; }
      d.decided = true;
      setChrome(false);
    }
    d.dx = dx;
    if (motion) setPage(`translate3d(${dx * 0.92}px,0,0)`, "none", "1");
  }

  function onPointerUp(event: React.PointerEvent) {
    const d = drag.current;
    if (!d.active) return;
    d.active = false;
    if (!d.decided) {
      const note = noteAt(event.clientX, event.clientY);
      if (note) setOpenNote(note);
      else handleTap(event.clientX);
      return;
    }
    const threshold = Math.min(90, window.innerWidth * 0.22);
    if (Math.abs(d.dx) > threshold) {
      void turn(d.dx > 0, true);
    } else if (motion) {
      // Not far enough: spring back, so a hesitant drag is obviously a non-event.
      setPage("translate3d(0,0,0)", `transform .3s ${EASE}, opacity .3s ${EASE}`, "1");
    }
  }

  /** The margin note under a tap, looked up through the tap layer into the chapter's iframe. */
  function noteAt(clientX: number, clientY: number): Note | null {
    if (!notesRef.current.byId.size) return null;
    for (const frame of hostRef.current?.querySelectorAll("iframe") ?? []) {
      const rect = frame.getBoundingClientRect();
      if (clientX < rect.left || clientX > rect.right || clientY < rect.top || clientY > rect.bottom) continue;
      const hit = frame.contentDocument?.elementFromPoint(clientX - rect.left, clientY - rect.top);
      const id = (hit?.closest?.(".away-note") as HTMLElement | null)?.dataset.note;
      return id ? notesRef.current.byId.get(id) ?? null : null;
    }
    return null;
  }

  function handleTap(clientX: number) {
    const x = clientX / window.innerWidth;
    if (x < 0.3) void turn(true);
    else if (x > 0.7) void turn(false);
    else setChrome((c) => !c); // the middle third is the controls, so a mis-tap never turns two pages
  }

  async function closeReader() {
    await record("close").catch(() => undefined);
    void flushOutbox("close");
    onClose();
  }

  return (
    <div style={{ position: "fixed", inset: 0, background: "var(--paper)", display: "flex", flexDirection: "column" }}>
      <div
        className="safe-top"
        style={{
          position: "absolute", top: 0, left: 0, right: 0, zIndex: 3,
          background: "color-mix(in srgb, var(--ground-raised) 92%, transparent)",
          backdropFilter: "saturate(180%) blur(20px)",
          WebkitBackdropFilter: "saturate(180%) blur(20px)",
          borderBottom: "1px solid var(--rule)",
          // Slide and fade rather than animate height: a height transition reflows its own
          // contents on every frame, which reads as a stutter however it is eased.
          transform: chrome ? "translate3d(0,0,0)" : "translate3d(0,-102%,0)",
          opacity: chrome ? 1 : 0,
          transition: motion ? `transform .34s ${EASE}, opacity .22s ease` : "none",
          pointerEvents: chrome ? "auto" : "none",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 4, padding: "8px 10px 10px" }}>
          <button onClick={() => void closeReader()} style={{ color: "var(--accent)", padding: "8px 10px", borderRadius: 8 }}>‹ Shelf</button>
          {/* A long title takes a second line rather than being cut off: on a phone there is no
              hover to recover a clipped one. */}
          <span style={{ flex: 1, minWidth: 0, textAlign: "center", fontSize: 13, lineHeight: 1.25, color: "var(--ink-dim)", overflowWrap: "anywhere" }}>
            {book.title}
          </span>
          <button onClick={() => setFontStep((s) => Math.max(0, s - 1))} style={{ padding: "8px 10px", fontSize: 14, borderRadius: 8 }}>A−</button>
          <button onClick={() => setFontStep((s) => Math.min(FONT_STEPS.length - 1, s + 1))} style={{ padding: "8px 10px", fontSize: 19, borderRadius: 8 }}>A+</button>
          <button onClick={() => setLight((l) => !l)} style={{ padding: "8px 10px", borderRadius: 8 }}>{light ? "☾" : "☀"}</button>
        </div>
      </div>

      <div
        style={{
          position: "relative", flex: 1, minHeight: 0,
          // With the chrome hidden there is nothing between the first line and the status bar,
          // so the top of the page is clipped by the notch. The bar supplies this inset when it
          // is shown; the page has to supply it itself when it is not.
          paddingTop: chrome ? 0 : "max(env(safe-area-inset-top), 8px)",
        }}
      >
        <div
          ref={hostRef}
          style={{
            position: "absolute", inset: 0, top: chrome ? 0 : "max(env(safe-area-inset-top), 8px)",
            willChange: "transform, opacity", backfaceVisibility: "hidden",
          }}
        />
        {/* Transparent tap layer: epub.js renders into an iframe that would otherwise eat the taps. */}
        <div
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={() => { drag.current.active = false; setPage("translate3d(0,0,0)", `transform .3s ${EASE}`, "1"); }}
          style={{ position: "absolute", inset: 0, zIndex: 2, touchAction: "pan-y" }}
        />
        {!ready && !failed && (
          <p style={{ position: "absolute", inset: 0, display: "grid", placeItems: "center", color: "var(--ink-dim)" }}>…</p>
        )}
        {failed && (
          // Above the tap layer, or its own "Shelf" button cannot be pressed.
          <div style={{ position: "absolute", inset: 0, zIndex: 3, display: "grid", placeItems: "center", padding: 32, textAlign: "center", background: "var(--ground)" }}>
            <div>
              <p style={{ color: "#c47b64" }}>{failed}</p>
              <p style={{ color: "var(--ink-dim)", fontSize: 14 }}>
                If this is the first time opening it, you need signal once to download it.
              </p>
              <button onClick={() => void closeReader()} style={{ color: "var(--accent)", marginTop: 8 }}>‹ Shelf</button>
            </div>
          </div>
        )}
      </div>

      {openNote && <NoteSheet bookId={book.id} note={openNote} onClose={() => setOpenNote(null)} />}

      <nav
        className="safe-bottom"
        style={{
          position: "absolute", left: 0, right: 0, bottom: 0, zIndex: 3,
          maxHeight: "46vh", overflowY: toc.length ? "auto" : "hidden",
          background: "color-mix(in srgb, var(--ground-raised) 94%, transparent)",
          backdropFilter: "saturate(180%) blur(20px)",
          WebkitBackdropFilter: "saturate(180%) blur(20px)",
          borderTop: "1px solid var(--rule)",
          transform: chrome && toc.length ? "translate3d(0,0,0)" : "translate3d(0,102%,0)",
          transition: motion ? `transform .34s ${EASE}` : "none",
          pointerEvents: chrome && toc.length ? "auto" : "none",
          overscrollBehavior: "contain",
        }}
      >
        {toc.map((item, i) => (
          <button
            key={`${item.href}-${i}`}
            onClick={() => { sizeAnchorRef.current = null; renditionRef.current?.display(item.href); setChrome(false); }}
            style={{
              display: "block", width: "100%", textAlign: "left", padding: "13px 18px",
              fontSize: 14, borderBottom: "1px solid var(--rule)",
            }}
          >
            {item.label || "—"}
          </button>
        ))}
      </nav>

      <div
        className="safe-bottom"
        style={{
          flexShrink: 0, padding: "0 14px 2px",
          opacity: chrome ? 0 : 1,
          transition: motion ? "opacity .22s ease" : "none",
        }}
      >
        <div style={{ height: 2, background: "var(--rule)", borderRadius: 2 }}>
          <div
            style={{
              height: "100%", width: `${Math.round(progress * 100)}%`,
              background: "var(--accent)", borderRadius: 2,
              transition: motion ? `width .3s ${EASE}` : "none",
            }}
          />
        </div>
      </div>
    </div>
  );
}

/** How far through the current chapter, 0..1 — the device-independent half of the locator. */
function chapterFraction(rendition: any, suppliedLocation?: any): number {
  const location = suppliedLocation ?? rendition?.currentLocation?.();
  const page = Number(location?.start?.displayed?.page);
  const pages = Number(location?.start?.displayed?.total);
  if (Number.isFinite(page) && Number.isFinite(pages) && page >= 1 && pages >= 1) {
    // This is the start of the displayed page divided by the full chapter width: page one is 0,
    // and the last page of N starts at (N-1)/N. It matches the original pixel ratio without
    // reaching into epub.js's private view arrays.
    return Math.min(1, Math.max(0, (page - 1) / pages));
  }

  // Old/synthetic EPUBs may omit displayed metrics. Keep a defensive fallback for them.
  const contents = rendition?.getContents?.()?.[0];
  const view = rendition?.manager?.views?._views?.[0];
  const element = view?.element ?? contents?.content;
  if (!element) return 0;
  const total = element.scrollWidth || element.scrollHeight || 0;
  const seen = Math.abs(view?.offset?.().left ?? 0) + (rendition?.manager?.container?.scrollLeft ?? 0);
  if (total <= 0) return 0;
  return Math.min(1, Math.max(0, seen / total));
}

function locationKey(location: any, rendition: any): string | null {
  if (!location?.start) return null;
  const spine = Number(location.start.index);
  const cfi = typeof location.start.cfi === "string" ? location.start.cfi : "";
  const fraction = chapterFraction(rendition, location);
  return `${spine}|${fraction.toPrecision(17)}|${cfi}`;
}

/** Page forward until we are at least @param target through the chapter. */
async function seekWithinChapter(rendition: any, target: number): Promise<void> {
  for (let guard = 0; guard < 400; guard += 1) {
    if (chapterFraction(rendition) >= target - 0.005) return;
    const before = rendition.currentLocation()?.start?.index;
    await rendition.next();
    if (rendition.currentLocation()?.start?.index !== before) {
      // Overshot into the next chapter: the saved place is at this chapter's end.
      await rendition.prev();
      return;
    }
  }
}

/** The class markNotes gives its spans. */
const NOTE_CLASS = "away-note";

/**
 * A CFI that names the place in the book as published, not in this app's annotated copy.
 *
 * Margin notes wrap their anchor words in spans, which split a paragraph's text into more pieces
 * than the EPUB has. epub.js's location tracker counts those pieces, so its CFIs point into a
 * DOM nobody else has: the Mac, Apple Books, or this phone before the notes load. Re-derive the
 * CFI with the spans ignored. Falls back to epub.js's own CFI if the conversion fails.
 */
function portableCfi(rendition: any, spine: number, cfi: string | undefined): string | undefined {
  if (!cfi) return cfi;
  try {
    const contents = (rendition.getContents() ?? []).find((c: any) => c.sectionIndex === spine);
    if (!contents?.document?.querySelector(`.${NOTE_CLASS}`)) return cfi;
    // Resolve as written (spans counted), then write it again with them ignored.
    const range = contents.range(cfi);
    return range ? contents.cfiFromRange(range, NOTE_CLASS) : cfi;
  } catch {
    return cfi;
  }
}

/**
 * epub.js's own form of a portable CFI, for the annotated copy on screen.
 *
 * epub.js writes a CFI with the note spans ignored correctly but cannot read one back (its
 * ignoreClass resolution returns nothing), so this walks the path itself: element steps count
 * elements other than note spans, and a text step runs through the text and the note spans
 * between two elements as one stretch, as the book has it. Returns the input when the chapter
 * has no notes, and undefined when the path does not fit.
 */
function nativeCfi(rendition: any, spine: number, cfi: string): string | undefined {
  try {
    const contents = (rendition.getContents() ?? []).find((c: any) => c.sectionIndex === spine);
    const doc: Document | undefined = contents?.document;
    if (!doc?.documentElement) return undefined;
    if (!doc.querySelector(`.${NOTE_CLASS}`)) {
      // No notes: the CFI is already in epub.js's form, if it fits this chapter at all.
      return contents.range(cfi) ? cfi : undefined;
    }
    const match = /!([^)]*)\)\s*$/.exec(cfi);
    if (!match) return undefined;
    const parts = match[1].split(",");
    const path = parts[0] + (parts.length > 1 ? parts[1] : "");
    const steps = [...path.matchAll(/\/(\d+)(?:\[[^\]]*\])?/g)].map((m) => Number(m[1]));
    let offset = Number(/:(\d+)(?:\[[^\]]*\])?\s*$/.exec(path)?.[1] ?? 0);
    const isNote = (n: Node) => n.nodeType === Node.ELEMENT_NODE && (n as Element).classList.contains(NOTE_CLASS);
    let node: Element = doc.documentElement;
    for (const step of steps) {
      if (step % 2 === 0) {
        const child = [...node.children].filter((c) => !isNote(c))[step / 2 - 1];
        if (!child) return undefined;
        node = child;
        continue;
      }
      let before = (step - 1) / 2;
      let last: Text | null = null;
      for (const child of [...node.childNodes]) {
        if (child.nodeType === Node.ELEMENT_NODE && !isNote(child)) {
          if (before === 0) break;
          before -= 1;
          continue;
        }
        if (before !== 0) continue;
        // A text node, or a note span whose text belongs to the same stretch.
        const texts: Text[] = child.nodeType === Node.TEXT_NODE ? [child as Text] : [];
        if (isNote(child)) {
          const walker = doc.createTreeWalker(child, NodeFilter.SHOW_TEXT);
          for (let t = walker.nextNode(); t; t = walker.nextNode()) texts.push(t as Text);
        }
        for (const text of texts) {
          last = text;
          if (offset < text.length) {
            const range = doc.createRange();
            range.setStart(text, offset);
            range.collapse(true);
            return contents.cfiFromRange(range);
          }
          offset -= text.length;
        }
      }
      if (!last) return undefined;
      const range = doc.createRange();
      range.setStart(last, last.length);
      range.collapse(true);
      return contents.cfiFromRange(range);
    }
    // The path ended on an element: its start.
    const range = doc.createRange();
    range.setStart(node, 0);
    range.collapse(true);
    return contents.cfiFromRange(range);
  } catch {
    return undefined;
  }
}

/**
 * Make sure the page shown holds @p cfi's target. epub.js's display() can stop a page short when
 * the target opens a page, which put a reopened book one page before where it was left.
 */
async function showTarget(rendition: any, spine: number, cfi: string): Promise<void> {
  for (let step = 0; step < 3; step++) {
    const contents = (rendition.getContents() ?? []).find((c: any) => c.sectionIndex === spine);
    const frame = contents?.document?.defaultView?.frameElement as HTMLElement | null;
    const range: Range | null = contents ? contents.range(cfi) : null;
    if (!frame || !range) return;
    const view = (frame.closest(".epub-container") ?? frame.parentElement)!.getBoundingClientRect();
    const probe = range.cloneRange();
    if (probe.startContainer.nodeType === Node.TEXT_NODE) {
      probe.setEnd(probe.startContainer, Math.min(probe.startOffset + 1, (probe.startContainer as Text).length));
    }
    const box = probe.getClientRects()[0] ?? probe.getBoundingClientRect();
    const x = frame.getBoundingClientRect().left + box.left;
    if (x >= view.right) await rendition.next();
    else if (x < view.left) await rendition.prev();
    else return;
  }
}

/** A CFI for the first character on screen, read from the page itself rather than epub.js's map. */
function firstVisibleCfi(rendition: any): string | undefined {
  try {
    for (const contents of rendition.getContents() ?? []) {
      const doc: Document = contents.document;
      const frame = doc?.defaultView?.frameElement as HTMLElement | null;
      if (!doc?.body || !frame) continue;
      // Frame coordinates to screen: the frame is the whole chapter laid out in columns, and
      // epub.js's container is the one page-wide window onto it.
      const left = frame.getBoundingClientRect().left;
      const view = (frame.closest(".epub-container") ?? frame.parentElement)!.getBoundingClientRect();
      const lo = view.left - left;
      const hi = view.right - left;
      const range = doc.createRange();
      const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const text = node.textContent ?? "";
        if (!text.trim()) continue;
        range.selectNodeContents(node);
        const box = range.getBoundingClientRect();
        if (box.right <= lo || box.left >= hi) continue;
        // The node is at least partly on screen. Its first on-screen character is the anchor;
        // a paragraph that began on the previous page is mostly not.
        for (let offset = 0; offset < text.length; offset++) {
          range.setStart(node, offset);
          range.setEnd(node, offset + 1);
          const rect = range.getBoundingClientRect();
          if (rect.width && rect.left >= lo && rect.left < hi) {
            range.collapse(true);
            // epub.js's own form: this goes straight back to display(), which reads only that.
            return contents.cfiFromRange(range);
          }
        }
      }
    }
  } catch { /* fall through to epub.js's own idea of the place */ }
  return rendition.currentLocation()?.start?.cfi;
}

/**
 * The stylesheet forced onto the book's own.
 *
 * Publisher CSS ships colours chosen for white paper — black body text, blue underlined
 * headings, red running titles. Setting `body { color }` alone leaves every element that names
 * its own colour untouched, which on a dark ground means black text on near-black.
 */
function themeCss(light: boolean, fontPercent: number): string {
  const ink = light ? "#241f18" : "#efe6d5";
  const paper = light ? "#f4ede0" : "#12100e";
  const quiet = light ? "#6b6152" : "#a89c88";
  return `
    html, body { color: ${ink} !important; background: ${paper} !important; }
    html { font-size: ${fontPercent}% !important; }
    *, *::before, *::after { background-color: transparent !important; background-image: none !important; }
    p, div, span, li, td, th, blockquote, figcaption, dd, dt, section, article {
      color: ${ink} !important;
    }
    h1, h2, h3, h4, h5, h6 { color: ${ink} !important; }
    em, i, strong, b, small, sup, sub { color: inherit !important; }
    a, a * { color: ${quiet} !important; text-decoration: none !important; }
    hr { border-color: ${quiet} !important; opacity: .4; }
    p { line-height: 1.55 !important; text-align: left !important; hyphens: auto; }
    .away-note { text-decoration: underline dotted ${light ? "#8a6520" : "#c8a15a"} !important;
                 text-decoration-thickness: 2px !important; text-underline-offset: 3px; }
    img, svg { max-width: 100% !important; height: auto !important;
               ${light ? "" : "filter: invert(0.9) hue-rotate(180deg);"} }
  `;
}

/** Put @param css into one content document, replacing any copy already there. */
function injectInto(contents: any, css: string) {
  const doc: Document | undefined = contents?.document;
  if (!doc?.head) return;
  let style = doc.getElementById("away-theme") as HTMLStyleElement | null;
  if (!style) {
    style = doc.createElement("style");
    style.id = "away-theme";
    doc.head.appendChild(style);
  }
  style.textContent = css;
}

function applyTheme(rendition: any, light: boolean, fontPercent: number) {
  const ink = light ? "#241f18" : "#efe6d5";
  const paper = light ? "#f4ede0" : "#12100e";

  // Inject raw CSS rather than going through themes.default(): epub.js serialises that object
  // into rules itself, and when the shape does not match what it expects it emits nothing at
  // all, silently — which reads as "the theme did not work" with no way to tell why.
  const css = themeCss(light, fontPercent);
  try {
    for (const contents of rendition.getContents() ?? []) {
      injectInto(contents, css);
    }
  } catch { /* no views rendered yet; the content hook covers those */ }

  // Override the BOOK's stylesheet, not just the body.
  //
  // Publisher CSS ships its own colours — blue underlined chapter headings, red running titles,
  // black body text — chosen for white paper. Setting only `body { color }` leaves every one of
  // them intact, so a night-mode page arrives with a bright blue heading on near-black. The
  // sweep has to reach the elements that name their own colour.
  // Belt as well as braces: these two reach the body even before any content hook has run.
  rendition.themes.override("color", ink);
  rendition.themes.override("background", paper);
}

/**
 * One margin note: picture, map, a few sentences. A bottom sheet over the page; tapping anywhere
 * outside it closes it, which is also what a reader expects of every sheet on the phone.
 */
function NoteSheet({ bookId, note, onClose }: { bookId: string; note: Note; onClose: () => void }) {
  const pictures = [note.image, note.map].filter(Boolean) as string[];
  let host = "";
  try { host = new URL(note.source).hostname.replace(/^en\./, ""); } catch { /* no link */ }
  return (
    <div onClick={onClose} style={{ position: "absolute", inset: 0, zIndex: 5, background: "rgb(0 0 0 / .28)", display: "flex", alignItems: "flex-end" }}>
      <section
        className="safe-bottom"
        onClick={(event) => event.stopPropagation()}
        aria-label={note.label}
        style={{
          width: "100%", maxHeight: "78vh", overflowY: "auto", overscrollBehavior: "contain",
          background: "var(--ground-raised)", borderTop: "1px solid var(--rule)",
          borderRadius: "14px 14px 0 0", padding: "14px 18px 18px",
        }}
      >
        {pictures.map((name) => (
          <img
            key={name}
            src={notePictureUrl(bookId, name)}
            alt={name.startsWith("map-") ? `Map: ${note.label}` : note.label}
            style={{ display: "block", width: "100%", maxHeight: "34vh", objectFit: "contain", borderRadius: 8, marginBottom: 10, background: "var(--ground)" }}
          />
        ))}
        <h2 style={{ font: "600 16px/1.35 inherit", margin: "2px 0 6px", color: "var(--ink)" }}>{note.label}</h2>
        <p style={{ fontSize: 15, lineHeight: 1.5, margin: 0, color: "var(--ink)" }}>{note.note}</p>
        <p style={{ fontSize: 11.5, lineHeight: 1.4, margin: "10px 0 0", color: "var(--ink-dim)", overflowWrap: "anywhere" }}>
          {[host, note.image && note.credit, note.map && "map: Natural Earth"].filter(Boolean).join(" · ")}
        </p>
      </section>
    </div>
  );
}
