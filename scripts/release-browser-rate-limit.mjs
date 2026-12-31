// The public limiter counts in 60-second windows and rounds the reset time it
// advertises up to a whole second, so a fresh window can end up to 61 seconds
// away. Waiting less than that reads the limit before it has reset.
export const RATE_WINDOW_MS = 60_000;
const RESET_ROUNDING_MS = 1_000;
// Timers may fire marginally early.
const TIMER_MARGIN_MS = 50;

/** Milliseconds until the window behind an X-RateLimit-Reset value is over. */
export function rateResetWaitMs(resetAtSeconds, now = Date.now()) {
  const untilReset = resetAtSeconds * 1_000 - now;
  if (!(untilReset <= RATE_WINDOW_MS + RESET_ROUNDING_MS)) {
    throw new Error(
      `rate limit reset is not within one window: ${resetAtSeconds} at ${now}`,
    );
  }
  return Math.max(0, untilReset) + TIMER_MARGIN_MS;
}
