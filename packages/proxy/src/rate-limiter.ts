/**
 * Per-lease token-bucket rate limiter.
 *
 * Each lease gets its own bucket holding up to `limitPerMinute` tokens. Tokens
 * refill continuously at the configured rate, so a lease may burst up to the
 * limit and then sustain one request every `60_000 / limitPerMinute` ms. The
 * clock is injected so tests advance fake time instead of sleeping.
 */
export interface LeaseRateLimiterOptions {
  /** Sustained requests per minute per lease. `0` disables limiting. */
  limitPerMinute: number;
  /** Clock in milliseconds. Defaults to `Date.now`. */
  clock?: () => number;
  /** Idle time after which a bucket is dropped during a prune pass. Defaults to 60s. */
  idleTtlMs?: number;
  /** Bucket count at which idle pruning starts. Defaults to 10. */
  pruneThreshold?: number;
}

export type RateLimitDecision = { allowed: true } | { allowed: false; retryAfter: number };

interface TokenBucket {
  tokens: number;
  lastRefillMs: number;
  lastAccessMs: number;
}

export class LeaseRateLimiter {
  readonly limitPerMinute: number;
  private readonly clock: () => number;
  private readonly idleTtlMs: number;
  private readonly pruneThreshold: number;
  private readonly buckets = new Map<string, TokenBucket>();

  constructor(options: LeaseRateLimiterOptions) {
    this.limitPerMinute = Math.max(0, options.limitPerMinute);
    this.clock = options.clock ?? Date.now;
    this.idleTtlMs = options.idleTtlMs ?? 60_000;
    this.pruneThreshold = options.pruneThreshold ?? 10;
  }

  /** Number of tracked lease buckets. */
  get size(): number {
    return this.buckets.size;
  }

  /** Whether a bucket currently exists for `leaseId`. */
  has(leaseId: string): boolean {
    return this.buckets.has(leaseId);
  }

  /**
   * Consumes one token for `leaseId` when one is available. A denial carries
   * the whole-second wait until the next token refills (at least 1).
   */
  check(leaseId: string): RateLimitDecision {
    if (this.limitPerMinute === 0) return { allowed: true };

    const now = this.clock();
    let bucket = this.buckets.get(leaseId);
    if (bucket === undefined) {
      bucket = {
        tokens: this.limitPerMinute,
        lastRefillMs: now,
        lastAccessMs: now,
      };
      this.buckets.set(leaseId, bucket);
    } else {
      const elapsedMs = Math.max(0, now - bucket.lastRefillMs);
      const addedTokens = (elapsedMs * this.limitPerMinute) / 60_000;
      bucket.tokens = Math.min(this.limitPerMinute, bucket.tokens + addedTokens);
      bucket.lastRefillMs = now;
      bucket.lastAccessMs = now;
    }

    this.pruneIdle(now);

    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return { allowed: true };
    }

    const needed = 1 - bucket.tokens;
    const msUntilRefill = (needed * 60_000) / this.limitPerMinute;
    return { allowed: false, retryAfter: Math.max(1, Math.ceil(msUntilRefill / 1_000)) };
  }

  /** Drops one lease bucket, or every bucket when `leaseId` is omitted. */
  reset(leaseId?: string): void {
    if (leaseId === undefined) {
      this.buckets.clear();
    } else {
      this.buckets.delete(leaseId);
    }
  }

  private pruneIdle(now: number): void {
    if (this.buckets.size < this.pruneThreshold) return;
    for (const [id, bucket] of this.buckets.entries()) {
      if (now - bucket.lastAccessMs >= this.idleTtlMs) {
        this.buckets.delete(id);
      }
    }
  }
}
