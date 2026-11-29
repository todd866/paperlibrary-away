/**
 * The passphrase guess limit: 50 wrong guesses in any 24 hours, across every device.
 *
 * Counted globally rather than per address because an address costs an attacker nothing to
 * change. While the limit holds, every attempt is refused, the right passphrase included —
 * otherwise the limit would only slow guessing, not stop it. A device that is already signed in
 * keeps its session and never sees the passphrase screen.
 */
export const GUESS_LIMIT = 50;
export const GUESS_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Wrong-guess times still inside the window, oldest first. */
export function recentFailures(failures: unknown, now: number): number[] {
  if (!Array.isArray(failures)) return [];
  return failures
    .filter((at): at is number => typeof at === "number" && Number.isFinite(at) && at > now - GUESS_WINDOW_MS && at <= now)
    .sort((a, b) => a - b);
}

/** Whether another attempt may be checked, and when the next one will be if not. */
export function guessAllowed(failures: number[], now: number): { allowed: boolean; retryAt: number | null } {
  if (failures.length < GUESS_LIMIT) return { allowed: true, retryAt: null };
  // The window reopens when enough of the oldest guesses age out to drop below the limit.
  return { allowed: false, retryAt: failures[failures.length - GUESS_LIMIT] + GUESS_WINDOW_MS };
}
