import { createHmac, timingSafeEqual } from "node:crypto";
import { cookies } from "next/headers";

/**
 * One reader, one passphrase, one cookie.
 *
 * There are no accounts here and there is no reason for any: this app exists so that one
 * person can read their own books on a plane. What the cookie protects is not an identity,
 * it is the book bytes — every EPUB is served by a route that refuses to stream without it.
 */

const COOKIE = "away_session";
const MAX_AGE_SECONDS = 90 * 24 * 60 * 60; // long: re-entering a passphrase at 38,000 feet is not possible

function secret(): string {
  const value = process.env.AWAY_SECRET;
  if (!value || value.length < 32) {
    // Failing loudly beats signing with a guessable key and believing the books are protected.
    throw new Error("AWAY_SECRET must be set to at least 32 characters");
  }
  return value;
}

function sign(expiresAtMs: number): string {
  const mac = createHmac("sha256", secret()).update(String(expiresAtMs)).digest("hex");
  return `${expiresAtMs}.${mac}`;
}

/** Constant-time compare of two strings that may differ in length. */
function equals(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) {
    // Compare anyway so the early return does not itself leak the length.
    timingSafeEqual(left, left);
    return false;
  }
  return timingSafeEqual(left, right);
}

/** Whether @param token is a signature this server issued and has not yet expired. */
export function isValidToken(token: string | undefined): boolean {
  if (!token) {
    return false;
  }
  const [expiry, mac] = token.split(".");
  if (!expiry || !mac) {
    return false;
  }
  const expiresAtMs = Number(expiry);
  if (!Number.isFinite(expiresAtMs) || expiresAtMs < Date.now()) {
    return false;
  }
  return equals(token, sign(expiresAtMs));
}

/** Whether @param candidate is the configured passphrase. Constant-time. */
export function isCorrectPassphrase(candidate: string): boolean {
  const expected = process.env.AWAY_PASSPHRASE;
  if (!expected) {
    throw new Error("AWAY_PASSPHRASE must be set");
  }
  return equals(candidate, expected);
}

export function newSessionCookie() {
  const expiresAtMs = Date.now() + MAX_AGE_SECONDS * 1000;
  return {
    name: COOKIE,
    value: sign(expiresAtMs),
    httpOnly: true,
    secure: true,
    sameSite: "lax" as const,
    path: "/",
    maxAge: MAX_AGE_SECONDS,
  };
}

/**
 * True when the caller holds a valid session.
 *
 * Note what this does NOT gate: a book already in the phone's Cache Storage is served by the
 * service worker without any request reaching this code. That is deliberate — the session
 * expiring mid-flight must not take the reader's books away.
 */
export async function hasSession(): Promise<boolean> {
  const jar = await cookies();
  return isValidToken(jar.get(COOKIE)?.value);
}

export const SESSION_COOKIE_NAME = COOKIE;
