import { describe, expect, it } from 'vitest';
import { LeaseRateLimiter } from './rate-limiter.js';

const START = 1_700_000_000_000;

function makeLimiter(limitPerMinute: number, options: { idleTtlMs?: number; pruneThreshold?: number } = {}) {
  const now = { value: START };
  const limiter = new LeaseRateLimiter({
    limitPerMinute,
    clock: () => now.value,
    ...options,
  });
  return { limiter, now };
}

function consume(limiter: LeaseRateLimiter, leaseId: string, count: number) {
  return Array.from({ length: count }, () => limiter.check(leaseId));
}

describe('LeaseRateLimiter burst allowance', () => {
  it('allows a burst up to the configured limit', () => {
    const { limiter } = makeLimiter(5);
    const decisions = consume(limiter, 'lease-1', 5);

    expect(decisions.every((decision) => decision.allowed)).toBe(true);
    expect(limiter.size).toBe(1);
    expect(limiter.has('lease-1')).toBe(true);
  });

  it('denies the request at limit + 1 with the seconds until one token refills', () => {
    const { limiter } = makeLimiter(5);
    consume(limiter, 'lease-1', 5);

    const denied = limiter.check('lease-1');
    expect(denied).toEqual({ allowed: false, retryAfter: 12 });
  });

  it('tracks each lease independently', () => {
    const { limiter } = makeLimiter(2);
    consume(limiter, 'lease-1', 2);

    expect(limiter.check('lease-1').allowed).toBe(false);
    expect(limiter.check('lease-2').allowed).toBe(true);
  });

  it('never reports a Retry-After below one second', () => {
    const { limiter } = makeLimiter(120);
    consume(limiter, 'lease-1', 120);

    expect(limiter.check('lease-1')).toEqual({ allowed: false, retryAfter: 1 });
  });
});

describe('LeaseRateLimiter refill', () => {
  it('refills the full bucket after 60 seconds', () => {
    const { limiter, now } = makeLimiter(5);
    consume(limiter, 'lease-1', 5);
    expect(limiter.check('lease-1').allowed).toBe(false);

    now.value += 60_000;

    const decisions = consume(limiter, 'lease-1', 5);
    expect(decisions.every((decision) => decision.allowed)).toBe(true);
    expect(limiter.check('lease-1').allowed).toBe(false);
  });

  it('refills partially at the configured rate', () => {
    const { limiter, now } = makeLimiter(10);
    consume(limiter, 'lease-1', 10);

    now.value += 30_000;

    expect(consume(limiter, 'lease-1', 5).every((decision) => decision.allowed)).toBe(true);
    expect(limiter.check('lease-1')).toEqual({ allowed: false, retryAfter: 6 });
  });

  it('waits for a whole token when the partial refill is below one', () => {
    const { limiter, now } = makeLimiter(10);
    consume(limiter, 'lease-1', 10);

    now.value += 3_000;

    expect(limiter.check('lease-1')).toEqual({ allowed: false, retryAfter: 3 });
  });

  it('does not refill when the clock moves backwards', () => {
    const { limiter, now } = makeLimiter(2);
    consume(limiter, 'lease-1', 2);

    now.value -= 60_000;

    expect(limiter.check('lease-1')).toEqual({ allowed: false, retryAfter: 30 });
  });

  it('caps refill at the configured limit', () => {
    const { limiter, now } = makeLimiter(2);
    consume(limiter, 'lease-1', 2);

    now.value += 24 * 60 * 60 * 1000;

    expect(consume(limiter, 'lease-1', 2).every((decision) => decision.allowed)).toBe(true);
    expect(limiter.check('lease-1').allowed).toBe(false);
  });
});

describe('LeaseRateLimiter idle eviction', () => {
  it('drops buckets idle for 60 seconds once the threshold is reached', () => {
    const { limiter, now } = makeLimiter(5);
    for (let i = 0; i < 10; i += 1) {
      limiter.check(`lease-${i}`);
    }
    expect(limiter.size).toBe(10);

    now.value += 60_000;
    expect(limiter.check('new-lease').allowed).toBe(true);

    expect(limiter.size).toBe(1);
    expect(limiter.has('lease-0')).toBe(false);
    expect(limiter.has('new-lease')).toBe(true);
  });

  it('keeps a recently used bucket while evicting idle ones', () => {
    const { limiter, now } = makeLimiter(5);
    for (let i = 0; i < 10; i += 1) {
      limiter.check(`lease-${i}`);
    }

    now.value += 50_000;
    expect(limiter.check('lease-0').allowed).toBe(true);

    now.value += 10_000;
    limiter.check('new-lease');

    expect(limiter.has('lease-0')).toBe(true);
    expect(limiter.has('lease-1')).toBe(false);
    expect(limiter.has('new-lease')).toBe(true);
    expect(limiter.size).toBe(2);
  });

  it('does not prune below the threshold', () => {
    const { limiter, now } = makeLimiter(5);
    for (let i = 0; i < 8; i += 1) {
      limiter.check(`lease-${i}`);
    }

    now.value += 60_000;
    limiter.check('new-lease');

    expect(limiter.size).toBe(9);
  });
});

describe('LeaseRateLimiter reset and disabled mode', () => {
  it('drops one lease bucket or all of them', () => {
    const { limiter } = makeLimiter(2);
    limiter.check('lease-1');
    limiter.check('lease-2');

    limiter.reset('lease-1');
    expect(limiter.has('lease-1')).toBe(false);
    expect(limiter.has('lease-2')).toBe(true);

    limiter.reset();
    expect(limiter.size).toBe(0);
  });

  it('allows every request without tracking buckets when the limit is zero', () => {
    const { limiter } = makeLimiter(0);

    expect(consume(limiter, 'lease-1', 100).every((decision) => decision.allowed)).toBe(true);
    expect(limiter.size).toBe(0);
  });

  it('defaults to the system clock', () => {
    const limiter = new LeaseRateLimiter({ limitPerMinute: 1 });

    expect(limiter.check('lease-1').allowed).toBe(true);
  });
});
