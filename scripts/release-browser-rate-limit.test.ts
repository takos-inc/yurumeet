import { expect, test } from "bun:test";
import {
  RATE_WINDOW_MS,
  rateResetWaitMs,
} from "./release-browser-rate-limit.mjs";

test("the wait always reaches the real reset, and never more than one window", () => {
  // The Core limiter: resetAt = first request + window, sent as whole seconds.
  for (let phase = 0; phase < 1_000; phase += 1) {
    const started = 1_798_718_900_000 + phase;
    const resetAt = started + RATE_WINDOW_MS;
    const advertised = Math.ceil(resetAt / 1_000);
    for (const elapsed of [0, 296, 30_000, 59_999]) {
      const now = started + elapsed;
      const resumed = now + rateResetWaitMs(advertised, now);
      expect(resumed).toBeGreaterThan(resetAt);
      expect(resumed - now).toBeLessThanOrEqual(RATE_WINDOW_MS + 1_050);
    }
  }
});

test("an elapsed reset needs only the timer margin and a longer one is refused", () => {
  expect(rateResetWaitMs(100, 200_000)).toBe(50);
  expect(() => rateResetWaitMs(162, 100_000)).toThrow("within one window");
  expect(() => rateResetWaitMs(Number.NaN, 0)).toThrow("within one window");
});
