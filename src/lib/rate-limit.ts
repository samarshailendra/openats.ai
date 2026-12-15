/**
 * DTR: added by DTR. A small fixed-window rate limiter, in memory: each server
 * process counts on its own and a restart resets the counts. That is enough to
 * slow a flood (the same limits as src/lib/api.ts), not a hard guarantee.
 */
export type RateLimiter = {
  /** Count one hit for `key`; true when the key is over its limit for this window. */
  hit(key: string): boolean;
  /** Seconds until the key's window ends (for Retry-After). */
  retryAfterSeconds(key: string): number;
};

/** Past this many keys, expired windows are swept so the map cannot grow without bound. */
const SWEEP_ABOVE = 5_000;

export function createRateLimiter(windowMs: number, max: number): RateLimiter {
  const windows = new Map<string, { start: number; count: number }>();

  return {
    hit(key) {
      const now = Date.now();
      if (windows.size > SWEEP_ABOVE) {
        for (const [k, w] of windows) if (now - w.start >= windowMs) windows.delete(k);
      }
      const w = windows.get(key);
      if (!w || now - w.start >= windowMs) {
        windows.set(key, { start: now, count: 1 });
        return false;
      }
      w.count++;
      return w.count > max;
    },
    retryAfterSeconds(key) {
      const w = windows.get(key);
      if (!w) return 1;
      return Math.max(1, Math.ceil((w.start + windowMs - Date.now()) / 1000));
    },
  };
}
