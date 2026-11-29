import { NextResponse } from "next/server";
import { hasSession } from "@/lib/session";
import { mergePositions, readPositions, type PositionUpdate } from "@/lib/library";
import { compareLocators, parseLocator, withPlausibleTime } from "@/lib/locator";

export const dynamic = "force-dynamic";

export async function GET() {
  if (!(await hasSession())) {
    return NextResponse.json({ error: "Not authorised" }, { status: 401 });
  }
  return NextResponse.json({ positions: await readPositions() });
}

/**
 * Record where the reader got to. Accepts a batch, because the phone spends whole flights
 * offline and flushes its outbox in one go when it lands.
 */
export async function PUT(request: Request) {
  if (!(await hasSession())) {
    return NextResponse.json({ error: "Not authorised" }, { status: 401 });
  }
  const startedAt = Date.now();
  const body = (await request.json().catch(() => null)) as {
    updates?: unknown;
    sync?: { reason?: unknown; online?: unknown };
  } | null;
  if (!body || !Array.isArray(body.updates)) {
    return NextResponse.json({ error: "updates must be an array" }, { status: 400 });
  }

  const received = body.updates.length;
  const updates: PositionUpdate[] = [];
  const seen = new Set<string>();
  for (const raw of body.updates.slice(0, 64)) {
    if (!raw || typeof raw !== "object") {
      continue;
    }
    const candidate = raw as { bookId?: unknown; locator?: unknown };
    const bookId = typeof candidate.bookId === "string" ? candidate.bookId : "";
    const parsed = parseLocator(candidate.locator);
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(bookId) || !parsed) {
      continue;
    }
    const locator = withPlausibleTime(parsed);
    // The browser outbox has one value per book. Be equally deterministic if a hand-written
    // request repeats one: keep the newest value and acknowledge the key once.
    const priorIndex = updates.findIndex((update) => update.bookId === bookId);
    if (priorIndex >= 0) {
      if (compareLocators(locator, updates[priorIndex].locator) >= 0) {
        updates[priorIndex] = { bookId, locator };
      }
      continue;
    }
    updates.push({ bookId, locator });
    seen.add(bookId);
  }

  const result = updates.length > 0
    ? await mergePositions(updates)
    : { positions: await readPositions(), accepted: 0, stale: 0, attempts: 1 };
  const rejected = received - updates.length;
  const timestamps = updates.map((update) => Date.parse(update.locator.ts));
  const reason = typeof body.sync?.reason === "string"
    ? body.sync.reason.replace(/[^a-z0-9_-]/gi, "").slice(0, 32)
    : "unspecified";

  // Privacy-safe operational breadcrumbs: enough to diagnose a recovered flight without logging
  // a title, book id, CFI, or reading position.
  console.info("position_sync", JSON.stringify({
    received,
    accepted: result.accepted,
    stale: result.stale,
    rejected,
    attempts: result.attempts,
    reason,
    online: body.sync?.online === true,
    oldestAgeMs: timestamps.length ? Math.max(0, Date.now() - Math.min(...timestamps)) : 0,
    durationMs: Date.now() - startedAt,
  }));

  return NextResponse.json(
    {
      positions: result.positions,
      acked: [...seen],
      rejected,
    },
    {
      headers: {
        "cache-control": "no-store",
      },
    },
  );
}
