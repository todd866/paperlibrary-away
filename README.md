# Away

The books you are part-way through, readable on a phone with no network.

Built for a flight. It holds three-to-five books, not a library.

## Why the blob store is private

Anything in a Vercel `/public` folder is a permanent, unauthenticated URL. A password in
front of the app would protect nothing if `…/books/red-mars.epub` were fetchable. So every
byte of book content is served by `/api/book/[id]`, which checks a signed session cookie and
streams from a **private** blob. No book has a public URL. The reader code is public and
harmless.

## Setup

```bash
vercel link
vercel blob store add away            # private store for the books
vercel env add AWAY_PASSPHRASE        # what you type on the phone
vercel env add AWAY_SECRET            # 32+ random chars, signs the cookie
vercel env pull .env.local
```

## Putting books on it

```bash
node scripts/publish-reading.mjs --dry-run   # see what would go
node scripts/publish-reading.mjs             # send it
```

Reads PaperLibrary's own config: the books you are between 0% and 98% through, with the
spine position the desktop reader recorded. Finished books are pruned.

## On the phone

Open the deployment in Safari, enter the passphrase, **Share → Add to Home Screen**. Open
each book once with signal so it downloads. After that it works in aeroplane mode.

## Margin notes

Nonfiction names people, places, units and public works it never shows. `scripts/annotate.mjs`
adds a tappable note for each: a model picks verbatim anchors per chapter, each is resolved
against Wikipedia (text + lead image), a second pass writes 2-4 sentences from that article
only, and places get a locator map drawn locally from Natural Earth (`scripts/locator-map.mjs`).
Anchors are re-checked verbatim against the chapter before bundling. Notes and pictures live
in the same private store as the books and download with them, so they work offline.

```bash
node scripts/annotate.mjs <bookId>                  # all stages; resumable
node scripts/annotate.mjs <bookId> --stage publish  # push a finished bundle
```

Working state lives in `~/.local/state/away-annotations/<bookId>`; Natural Earth data in
`~/.local/state/away-annotations/_ne`. Codex runs at `--effort low` by default.

## The locator

Positions sync as `{ spine, fraction, ts }` — a spine index and how far through that
chapter. Deliberately not a pixel offset: a pixel means something different on every screen,
so a synced pixel offset lands you in the wrong place on a phone. A strictly newer timestamp
wins; equal replays are idempotent.

## Bringing a flight position back to the Mac

Pull once before opening the desktop reader:

```bash
./scripts/pull-positions.sh
```

For automatic landing/login pulls, validate and then explicitly install the repository's launchd
job:

```bash
./scripts/install-pull-launchd.sh --dry-run
./scripts/install-pull-launchd.sh --install
```

The job runs at login and every 30 seconds. It contains no token: the wrapper reads this private
checkout's `.env.local`, and `pull-positions.mjs` atomically writes an owner-only
`away-remote-positions.json` under PaperLibrary's AppData directory. The sidecar contains only
hashed/normalised identity hints and `{spine, fraction, ts}` — never credentials, Blob URLs, CFIs,
authors, full source paths, or book bytes. PaperLibrary reads that file locally and adopts a match
only when it is newer than its timestamped local position.

The reverse path stays outside the app too: PaperLibrary saves a within-chapter fraction and
timestamp alongside its exact local pixel position; `publish-reading.mjs` conditionally merges a
newer Mac locator into the private cloud store.

## Offline connection diagnostics

The service worker keeps a bounded, sanitized history of network failures in a separate local
IndexedDB database (`away-diagnostics-v1`). It survives reloads and service-worker shell updates.
Entries contain a timestamp, route/phase, timeout or network kind, and HTTP status where present;
they do not contain book titles, content, credentials, or query-bearing URLs.

From the browser console after the app has loaded:

```js
await new Promise((resolve) => {
  const channel = new MessageChannel();
  channel.port1.onmessage = (event) => resolve(event.data);
  const worker = navigator.serviceWorker.controller;
  if (!worker) return resolve([]);
  worker.postMessage({ type: "GET_AWAY_DIAGNOSTICS" }, [channel.port2]);
})
```

App code can use `readAwayDiagnostics()` from `lib/diagnostics.ts` for the same result.
