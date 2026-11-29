# Away — an offline EPUB reader for flights

**Date:** 2026-07-25
**Status:** approved, implementing

## What it is

A small web app, added to the iPhone home screen, that holds the three-to-five books
you are currently part-way through and lets you read them with no network at all.
Its reason to exist is a long flight.

It is not a library. It is not a second PaperLibrary. It holds what you are reading
now, and it reads well.

## Constraint that shapes everything

The books are copyrighted and are not to be published. Anything in a Vercel `/public`
folder is a permanent public URL, so a password in front of the *app* protects nothing
if `…/books/red-mars.epub` is fetchable. Therefore:

**Every byte of book content is served by a route handler that checks a signed cookie
and streams from a private Blob store. No book has a public URL.**

The reader code itself is public and harmless.

## Shape

```
PaperLibrary (Mac)                  Vercel                     iPhone PWA
─────────────────                   ──────                     ──────────
launchd
  ├─ diff Keep-reading ──publish──▶ Blob (private)
  └─ credentialed pull ◀─────────── positions
       │
       └─ atomic AppData sidecar (no secrets; desktop reads locally)
                                      ▲   │
                                      │   └──/api/book/[id]──▶ cached for offline
                                      │       (checks cookie)
  reading position ◀──────sync──────▶ /api/position ◀────────▶ position + outbox
```

## Components

| Unit | Does | Depends on |
|---|---|---|
| `POST /api/session` | passphrase → httpOnly signed cookie, 90 days | `AWAY_PASSPHRASE`, `AWAY_SECRET` |
| `GET /api/books` | the manifest: id, title, author, size, locator | Blob, session |
| `GET /api/book/[id]` | streams one EPUB from private Blob | Blob, session |
| `GET/PUT /api/position` | portable reading locators, last-write-wins | Blob, session |
| Reader UI | paginated text, tap to turn, font size, TOC, dark, progress | epub.js |
| Service worker | precache shell; cache books on first fetch; serve offline | — |
| `publish-reading` | diff Keep-reading against Blob, upload new, prune finished | PaperLibrary config, Blob |

## The portable locator

PaperLibrary stores `spineIndex, scrollOffsetPx` (`epubwebreader.cpp` around
`saveReadingPosition`). **A pixel offset is meaningless on another device** — different
screen, font size and column width. Syncing it verbatim lands you in the wrong place
every time and makes the feature feel broken without an obvious cause.

The synced locator is therefore device-independent:

```json
{ "spine": 10, "fraction": 0.42, "ts": "2026-07-25T02:10:00Z" }
```

`spine` is the spine item index; `fraction` is how far through that item, which both ends
already know (PaperLibrary has `scrollOffset / maxScroll`; epub.js reports it directly).
This lands within a paragraph or two, which is what resuming needs.

A character offset would be exact, and is a contained upgrade later if the approximation
annoys in practice. It is deliberately not the first version: it requires mapping a scroll
position to a text node on both ends for precision nobody has yet asked for.

PaperLibrary keeps its pixel offset for its own restore. The portable locator is recorded
*alongside* it, not instead of it.

## Auth and offline

One passphrase. `POST /api/session` sets an httpOnly, signed, 90-day cookie.

The cookie gates *downloading*. Once a book is in Cache Storage the service worker serves
it without touching the network, so an expired session mid-flight changes nothing. The app
calls `navigator.storage.persist()` — iOS grants it to home-screen apps — so books are not
evicted between trips.

Positions are written to IndexedDB immediately and to an outbox; the outbox flushes when
there is signal. Reconciliation uses strictly newer ISO timestamps; equal updates are replays.
The server merge is conditional on the Blob ETag so concurrent phone and publisher writes cannot
silently replace one another.

The desktop process never receives a Blob credential and never performs network I/O. A small
credentialed script atomically writes `away-remote-positions.json` in PaperLibrary's AppData
directory. Its v1 contract contains only normalized title/basename keys, a full local-path hash
when available, and `{spine, fraction, ts}`. PaperLibrary converts the fraction to
`fraction * renderedMaxScroll` only after the matching spine item renders, preserving its exact
pixel position separately. Local positions carry their own timestamp and within-spine fraction so
the publisher can merge newer Mac reading in the other direction.

```json
{
  "schema": "paperlibrary.away_positions.v1",
  "pulledAt": "2026-07-27T08:00:00.000Z",
  "books": {
    "<published id>": {
      "bookId": "<published id>",
      "titleKey": "<normalized title>",
      "pathKey": "<sha1 of full local path, or empty>",
      "basenameKey": "<normalized source basename>",
      "locator": { "spine": 36, "fraction": 0.42, "ts": "2026-07-27T07:59:31.000Z" }
    }
  }
}
```

Three to five books at 2–5 MB is about 20 MB. Not near any limit.

## Publishing

A launchd job on the Mac, daily: read what PaperLibrary says is part-read
(`0 < progress < 0.98`), upload anything new to Blob, prune anything finished. Vercel's
cron cannot reach the Mac, so it must be local, and it only runs when the Mac is awake —
hence the same script is runnable by hand as the pre-flight fallback.

## Where the code lives

A new repo, `paperlibrary-away`. `PaperLibrary-dev` is a C++/Qt tree with a deliberate
public-export discipline; a TypeScript Vercel app inside it would complicate that export.

What lands in `PaperLibrary-dev` is only: the portable-locator change, and the publish
script.

## Explicitly not building

Accounts. Multi-user. A library browser beyond a list. Search. Highlights. Any
server-rendered reading UI. It is a plane reader.

## Risks

- **iOS Safari is the entire platform.** No fallback. Standalone-mode behaviour needs a
  real check in aeroplane mode before relying on it.
- **launchd runs only when the Mac is awake.** Mitigated by the manual command.
- The daily sync uploads on days with no flight. Accepted: it is a few MB.

## Done means

Aeroplane mode, phone, home-screen icon: opens, lists your current books, opens one at
the place the Mac left off, turns pages, remembers where you stopped, and on landing the
Mac agrees.
