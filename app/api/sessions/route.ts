import { NextResponse } from "next/server";
import { hasSession } from "@/lib/session";
import { mergeReadingSessions, readSessions } from "@/lib/library";
import { parseSession, type ReadingSession } from "@/lib/sessions";

export const dynamic = "force-dynamic";

/** One flush must not be able to claim an unbounded amount of history. */
const MAX_BATCH = 64;

export async function GET() {
  if (!(await hasSession())) {
    return NextResponse.json({ error: "Not authorised" }, { status: 401 });
  }
  return NextResponse.json({ sessions: await readSessions() }, {
    headers: { "cache-control": "no-store" },
  });
}

/**
 * Record what was read, in sittings.
 *
 * Accepts a batch for the same reason the position route does: the phone spends whole flights
 * offline and flushes its outbox in one go when it lands. Unlike a position, a session is not
 * needed to resume reading, so a rejected record is dropped quietly rather than retried forever.
 */
export async function PUT(request: Request) {
  if (!(await hasSession())) {
    return NextResponse.json({ error: "Not authorised" }, { status: 401 });
  }
  const startedAt = Date.now();
  const body = (await request.json().catch(() => null)) as {
    sessions?: unknown;
    sync?: { reason?: unknown; online?: unknown };
  } | null;
  if (!body || !Array.isArray(body.sessions)) {
    return NextResponse.json({ error: "sessions must be an array" }, { status: 400 });
  }

  const received = body.sessions.length;
  const incoming: ReadingSession[] = [];
  const acked = new Set<string>();
  for (const raw of body.sessions.slice(0, MAX_BATCH)) {
    const session = parseSession(raw);
    if (!session) {
      continue;
    }
    // A batch that repeats one id is answered deterministically: the later sitting wins, and the
    // key is acknowledged once so the client can clear it.
    const priorIndex = incoming.findIndex((candidate) => candidate.sessionId === session.sessionId);
    if (priorIndex >= 0) {
      if (Date.parse(session.endedAt) >= Date.parse(incoming[priorIndex].endedAt)) {
        incoming[priorIndex] = session;
      }
    } else {
      incoming.push(session);
    }
    acked.add(session.sessionId);
  }

  const result = incoming.length > 0
    ? await mergeReadingSessions(incoming)
    : { sessions: await readSessions(), accepted: 0, stale: 0, attempts: 1 };
  const rejected = received - incoming.length;
  const reason = typeof body.sync?.reason === "string"
    ? body.sync.reason.replace(/[^a-z0-9_-]/gi, "").slice(0, 32)
    : "unspecified";

  // Counts and durations only: no title, book key, session id, spine index or timestamp. The same
  // bar the position route holds, and it matters more here because these records ARE the reading
  // history rather than merely a place in it.
  console.info("session_sync", JSON.stringify({
    received,
    accepted: result.accepted,
    stale: result.stale,
    rejected,
    attempts: result.attempts,
    reason,
    online: body.sync?.online === true,
    durationMs: Date.now() - startedAt,
  }));

  return NextResponse.json(
    { accepted: result.accepted, stale: result.stale, acked: [...acked], rejected },
    { headers: { "cache-control": "no-store" } },
  );
}
