import { NextResponse } from "next/server";
import { isCorrectPassphrase, newSessionCookie, hasSession } from "@/lib/session";
import { releaseGuess, reserveGuess } from "@/lib/library";

/** Whether this device already holds a session, so the app can skip the passphrase screen. */
export async function GET() {
  return NextResponse.json({ authenticated: await hasSession() });
}

/**
 * Sign in. Every attempt spends one of 50 slots a day before the passphrase is looked at (see
 * lib/guesses.ts); a correct one gives its slot back.
 */
export async function POST(request: Request) {
  const now = Date.now();
  let reservation: Awaited<ReturnType<typeof reserveGuess>>;
  try {
    reservation = await reserveGuess(now);
  } catch {
    // Unable to count, so unable to limit: refuse rather than check unrecorded. Books come
    // from the same store, so while it is down there is nothing to sign in to anyway.
    return NextResponse.json({ error: "Try again shortly" }, { status: 503 });
  }
  if (!reservation.allowed) {
    const retryAt = reservation.retryAt;
    return NextResponse.json(
      { error: "Too many wrong guesses", retryAt: new Date(retryAt).toISOString() },
      { status: 429, headers: { "retry-after": String(Math.max(1, Math.ceil((retryAt - now) / 1000))) } },
    );
  }

  const { passphrase } = (await request.json().catch(() => ({}))) as { passphrase?: string };
  if (typeof passphrase !== "string" || !isCorrectPassphrase(passphrase)) {
    // Deliberately identical for wrong and missing: nothing to learn from the difference.
    return NextResponse.json({ error: "Not authorised" }, { status: 401 });
  }
  await releaseGuess(now).catch(() => undefined);
  const response = NextResponse.json({ authenticated: true });
  response.cookies.set(newSessionCookie());
  return response;
}
