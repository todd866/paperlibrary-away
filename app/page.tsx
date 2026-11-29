"use client";

import { useCallback, useEffect, useState } from "react";
import Reader from "./reader";
import {
  adoptIfNewer,
  flushOutbox,
  pendingOutboxCount,
  requestPersistence,
} from "@/lib/store";
import { installAwayDiagnosticsSupport } from "@/lib/diagnostics";
import { notesUrl } from "@/lib/notes";
import type { Locator } from "@/lib/library";

type Shelved = {
  id: string;
  title: string;
  author: string;
  bytes: number;
  contentVersion: string | null;
  notesVersion: string | null;
  locator: Locator | null;
};

const bookUrl = (book: { id: string; contentVersion: string | null }) =>
  `/api/book/${book.id}${book.contentVersion ? `?v=${encodeURIComponent(book.contentVersion)}` : ""}`;

let downloading: Promise<void> | null = null;

/**
 * Bring every shelved book down while there is signal.
 *
 * Otherwise a book is readable offline only once it has been opened online, and the moment that
 * gets forgotten is the rushed one at the gate. The request goes through the service worker,
 * which stores the complete book before it answers, so the body itself can be discarded here.
 * One at a time, single-flight, and a no-op for anything already cached.
 */
function downloadShelf(books: { id: string; contentVersion: string | null; notesVersion: string | null }[]): Promise<void> {
  if (downloading || !navigator.onLine || !navigator.serviceWorker?.controller || !("caches" in window)) {
    return downloading ?? Promise.resolve();
  }
  downloading = (async () => {
    // "signed-out" ends the run; a failed download moves on to the next book, so one large book
    // that cannot finish on this connection does not leave every book after it unsaved.
    const fetchOnce = async (url: string): Promise<"ok" | "failed" | "signed-out"> => {
      try {
        if (await caches.match(url)) return "ok";
        const response = await fetch(url);
        await response.body?.cancel();
        if (response.status === 401) return "signed-out";
        return response.ok ? "ok" : "failed";
      } catch {
        return "failed";
      }
    };
    const offline = () => typeof navigator !== "undefined" && navigator.onLine === false;
    for (const book of books) {
      if (offline()) return; // the next launch or reconnect carries on
      if (await fetchOnce(bookUrl(book)) === "signed-out") return;
    }
    // Margin notes after every book: a book with no pictures is still a book on the plane.
    for (const book of books) {
      if (offline()) return;
      if (!book.notesVersion) continue;
      const url = notesUrl(book.id, book.notesVersion);
      const state = await fetchOnce(url);
      if (state === "signed-out") return;
      if (state === "failed") continue;
      try {
        const { notes } = await (await fetch(url)).json() as { notes: { image: string | null; map: string | null }[] };
        for (const name of new Set(notes.flatMap((n) => [n.image, n.map]).filter(Boolean) as string[])) {
          if (await fetchOnce(`/api/notes/${book.id}/${name}`) === "signed-out") return;
        }
      } catch { /* this book's pictures wait for the next run */ }
    }
  })().finally(() => { downloading = null; });
  return downloading;
}

/**
 * The whole app is one screen that becomes another: a shelf of three-to-five books, and the
 * book you tapped. There is no routing because there is nowhere else to go, and a route change
 * is one more thing to get wrong when the network is gone.
 */
export default function Home() {
  const [authenticated, setAuthenticated] = useState<boolean | null>(null);
  const [books, setBooks] = useState<Shelved[] | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadShelf = useCallback(async () => {
    try {
      const response = await fetch("/api/books");
      if (response.status === 401) {
        setAuthenticated(false);
        return;
      }
      if (!response.ok) {
        throw new Error(`Shelf request failed: ${response.status}`);
      }
      const data = await response.json() as { books?: Shelved[] };
      const reconciled = await Promise.all((data.books ?? []).map(async (book) => ({
        ...book,
        // A cached shelf can carry the pre-flight server locator. The phone's durable IndexedDB
        // checkpoint wins when it is newer, so labels and the reader agree even while offline.
        locator: (await adoptIfNewer(book.id, book.locator)) ?? null,
      })));
      setBooks(reconciled);
      setAuthenticated(true);
      setError(null);
      void downloadShelf(reconciled);
    } catch {
      // Offline with nothing cached yet. The service worker answers this once there is a shelf.
      setBooks((current) => current ?? []);
      setAuthenticated((current) => current ?? true);
    }
  }, []);

  useEffect(() => {
    installAwayDiagnosticsSupport();
    if ("serviceWorker" in navigator) {
      // On a first visit the shelf usually loads before the worker controls the page, so neither
      // the shelf nor the books were cached. Load again once it does, which caches both.
      navigator.serviceWorker.addEventListener("controllerchange", () => void loadShelf());
      navigator.serviceWorker.register("/sw.js").catch(() => {
        setError("Offline reading is unavailable — the service worker did not register.");
      });
    }
    void requestPersistence();
  }, [loadShelf]);

  // Anything the phone learned while offline goes up the moment there is signal again.
  useEffect(() => {
    const reconcile = async (reason: string) => {
      // Render the cached shelf immediately; a weak "online" connection must not hold the whole
      // app behind the upload timeout. Refresh once more only when queued state reached the server.
      await loadShelf();
      if (await pendingOutboxCount() > 0 && await flushOutbox(reason)) {
        await loadShelf();
      }
    };
    const online = () => void reconcile("online");
    const visibility = () => {
      if (document.visibilityState === "visible") {
        void reconcile("visible");
      } else {
        // The reader's own handler takes a final checkpoint. Single-flight draining notices that
        // write even if this listener happened to begin first.
        void flushOutbox("hidden");
      }
    };
    void reconcile("launch");
    window.addEventListener("online", online);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      window.removeEventListener("online", online);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [loadShelf]);

  if (authenticated === false) {
    return <Gate onUnlocked={() => {
      void loadShelf();
      void flushOutbox("reauthenticated");
    }} />;
  }
  if (openId) {
    const book = books?.find((b) => b.id === openId);
    if (book) {
      return <Reader book={book} onClose={() => { setOpenId(null); void loadShelf(); }} />;
    }
  }
  return <Shelf books={books} error={error} onOpen={setOpenId} />;
}

function Gate({ onUnlocked }: { onUnlocked: () => void }) {
  const [passphrase, setPassphrase] = useState("");
  const [busy, setBusy] = useState(false);
  const [wrong, setWrong] = useState(false);
  // Set when the guess limit holds: the time attempts are accepted again.
  const [lockedUntil, setLockedUntil] = useState<string | null>(null);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setWrong(false);
    setLockedUntil(null);
    const response = await fetch("/api/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ passphrase }),
    }).catch(() => null);
    setBusy(false);
    if (response?.ok) {
      onUnlocked();
    } else if (response?.status === 429) {
      const { retryAt } = await response.json().catch(() => ({})) as { retryAt?: string };
      const at = retryAt ? new Date(retryAt) : null;
      setLockedUntil(at && Number.isFinite(at.getTime())
        ? at.toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" })
        : "later");
    } else {
      setWrong(true);
    }
  }

  return (
    <main style={{ display: "grid", placeItems: "center", minHeight: "100dvh", padding: "0 32px", paddingTop: "env(safe-area-inset-top)" }}>
      <form onSubmit={submit} style={{ width: "100%", maxWidth: 320, textAlign: "center" }}>
        <h1 style={{ font: "600 15px/1.4 inherit", letterSpacing: "0.16em", textTransform: "uppercase", color: "var(--ink-dim)", margin: "0 0 28px" }}>
          Away
        </h1>
        <input
          type="password"
          value={passphrase}
          onChange={(e) => setPassphrase(e.target.value)}
          placeholder="Passphrase"
          autoComplete="current-password"
          autoFocus
          style={{
            width: "100%", padding: "13px 16px", borderRadius: 10, textAlign: "center",
            background: "var(--ground-raised)", color: "var(--ink)",
            border: `1px solid ${wrong ? "#a4553f" : "var(--rule)"}`, outline: "none",
          }}
        />
        <button
          type="submit"
          disabled={busy || !passphrase}
          style={{
            width: "100%", marginTop: 12, padding: "13px 16px", borderRadius: 10,
            background: "var(--accent)", color: "#12100e", fontWeight: 600,
            opacity: busy || !passphrase ? 0.45 : 1,
          }}
        >
          {busy ? "…" : "Unlock"}
        </button>
        {wrong && <p style={{ color: "#c47b64", fontSize: 14, marginTop: 14 }}>Not that one.</p>}
        {lockedUntil && <p style={{ color: "#c47b64", fontSize: 14, marginTop: 14 }}>Too many wrong guesses. Try again {lockedUntil === "later" ? "later" : `after ${lockedUntil}`}.</p>}
      </form>
    </main>
  );
}

/** "ch. 12" reads better than "0% of ch. 12" when the position came from a bookmark. */
function locatorLabel(l: Locator): string {
  const pct = Math.round(l.fraction * 100);
  return pct > 0 ? `${pct}% of ch. ${l.spine + 1}` : `ch. ${l.spine + 1}`;
}

function Shelf({ books, error, onOpen }: { books: Shelved[] | null; error: string | null; onOpen: (id: string) => void }) {
  return (
    <main
      style={{
        maxWidth: 640, margin: "0 auto",
        paddingTop: "calc(env(safe-area-inset-top) + 20px)",
        paddingBottom: "calc(env(safe-area-inset-bottom) + 40px)",
        paddingLeft: 20, paddingRight: 20,
      }}
    >
      <h1 style={{ font: "600 15px/1.4 inherit", letterSpacing: "0.16em", textTransform: "uppercase", color: "var(--ink-dim)", margin: "8px 0 24px" }}>
        Away
      </h1>
      {error && <p style={{ color: "#c47b64", fontSize: 14 }}>{error}</p>}
      {books === null && <p style={{ color: "var(--ink-dim)" }}>…</p>}
      {books?.length === 0 && (
        <p style={{ color: "var(--ink-dim)", lineHeight: 1.6 }}>
          Nothing here yet. Run <code style={{ color: "var(--ink)" }}>publish-reading</code> on the Mac,
          then open this once with signal so the books come down.
        </p>
      )}
      <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 10 }}>
        {books?.map((book, i) => (
          <li
            key={book.id}
            style={{
              // Tiles arrive in sequence rather than all at once: a shelf that assembles reads
              // as considered, and the stagger is short enough not to delay the first tap.
              animation: `away-rise .34s cubic-bezier(0.32,0.72,0,1) both`,
              animationDelay: `${Math.min(i, 7) * 32}ms`,
            }}
          >
            <button className="tile" onClick={() => onOpen(book.id)}>
              <span style={{ display: "block", fontWeight: 600, marginBottom: 3 }}>{book.title}</span>
              <span style={{ display: "block", fontSize: 13, color: "var(--ink-dim)" }}>
                {[book.author, book.locator ? locatorLabel(book.locator) : null].filter(Boolean).join(" · ")}
              </span>
            </button>
          </li>
        ))}
      </ul>
    </main>
  );
}
