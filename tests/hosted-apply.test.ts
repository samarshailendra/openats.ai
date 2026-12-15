import { afterEach, describe, expect, it, vi } from 'vitest';
import { hostedApplyClosedMessage, hostedApplyEnabled, websiteCareersUrl, websiteUrl } from '@/lib/hosted-apply';
import { createRateLimiter } from '@/lib/rate-limit';
import { applyAction } from '@/app/careers/actions';

/** The HOSTED_APPLY switch and the rate limiter the apply API uses. No database needed. */

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe('HOSTED_APPLY', () => {
  it('leaves the hosted form on unless it is exactly 0', () => {
    expect(hostedApplyEnabled()).toBe(true);
    for (const v of ['1', '', 'true', 'off']) {
      vi.stubEnv('HOSTED_APPLY', v);
      expect(hostedApplyEnabled(), `HOSTED_APPLY=${v}`).toBe(true);
    }
    vi.stubEnv('HOSTED_APPLY', '0');
    expect(hostedApplyEnabled()).toBe(false);
    vi.stubEnv('HOSTED_APPLY', ' 0 ');
    expect(hostedApplyEnabled()).toBe(false);
  });

  it('reads WEBSITE_URL without a trailing slash, and null when unset', () => {
    expect(websiteUrl()).toBeNull();
    expect(websiteCareersUrl()).toBeNull();
    vi.stubEnv('WEBSITE_URL', 'https://www.example.com/');
    expect(websiteUrl()).toBe('https://www.example.com');
  });

  it('adds /careers itself, so the careers page is the address plus /careers', () => {
    vi.stubEnv('WEBSITE_URL', 'https://dreamturnsreality.com');
    expect(websiteCareersUrl()).toBe('https://dreamturnsreality.com/careers');
  });

  it('words the refusal with the website when there is one', () => {
    expect(hostedApplyClosedMessage()).toBe('Applications are accepted on our website.');
    vi.stubEnv('WEBSITE_URL', 'https://www.example.com');
    expect(hostedApplyClosedMessage()).toBe('Applications are accepted on our website: https://www.example.com/careers');
  });

  it('makes the apply action refuse before it reads or saves anything', async () => {
    vi.stubEnv('HOSTED_APPLY', '0');
    vi.stubEnv('WEBSITE_URL', 'https://www.example.com');
    // No fields at all: were the switch not checked first, this would answer "Name and email are required."
    const result = await applyAction(undefined, new FormData());
    expect(result?.error).toBe('Applications are accepted on our website: https://www.example.com/careers');
  });
});

describe('createRateLimiter', () => {
  it('allows `max` hits per key per window, then refuses until the window ends', () => {
    vi.useFakeTimers();
    const limiter = createRateLimiter(60_000, 3);
    expect([1, 2, 3].map(() => limiter.hit('a'))).toEqual([false, false, false]);
    expect(limiter.hit('a')).toBe(true);
    expect(limiter.hit('b')).toBe(false); // another key has its own count
    expect(limiter.retryAfterSeconds('a')).toBe(60);
    vi.advanceTimersByTime(30_000);
    expect(limiter.retryAfterSeconds('a')).toBe(30);
    vi.advanceTimersByTime(30_000);
    expect(limiter.hit('a')).toBe(false); // a new window
  });
});
