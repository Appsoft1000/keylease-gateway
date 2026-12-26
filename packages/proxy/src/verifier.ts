/**
 * Lease verification for incoming requests.
 *
 * Two independent checks are combined:
 *   1. the bearer token's ed25519 signature and validity window (offline), and
 *   2. the lease's current on-chain state over Soroban RPC, cached for a short
 *      TTL so a busy proxy does not issue one RPC call per request.
 *
 * On top of that this verifier keeps the *local* call counter: each allowed
 * request increments it, and a lease is refused once its quota is spent.
 *
 * LRU counter eviction invariant: Local counters must never drop uncommitted
 * quota. When maxCounters is reached, pending quota is flushed through the
 * quotaSink and the evicted lease's cached state is invalidated before
 * removing the local counter, ensuring on-chain calls_used reflects all
 * served traffic and prevents double-spending quota.
 */
import {
  TokenVerificationError,
  parseSessionToken,
  verifySessionToken,
} from '@keylease/cli/token';
import type { SessionTokenPayload } from '@keylease/cli/token';
import { LeaseNotFoundError, type LeaseState } from '@keylease/cli/soroban';
import { DEFAULT_TTL_MS, TtlCache } from './cache.js';
import type { QuotaSink } from './quota.js';
import { LeaseRateLimiter } from './rate-limiter.js';

export interface LeaseStateProvider {
  getLeaseState(leaseId: string): Promise<LeaseState>;
  /** Optional health/readiness probe. */
  isReady?: () => boolean | Promise<boolean>;
}

export type FailureReason =
  | 'missing_token'
  | 'invalid_authorization'
  | 'invalid_token'
  | 'token_expired'
  | 'token_lifetime_exceeded'
  | 'token_lease_mismatch'
  | 'lease_not_found'
  | 'verification_unavailable'
  | 'lease_inactive'
  | 'lease_expired'
  | 'consumer_mismatch'
  | 'quota_exhausted'
  | 'lease_service_mismatch'
  | 'rate_limited'
  | 'concurrent_limit_exceeded';

const FAILURE_REASONS: readonly FailureReason[] = [
  'missing_token',
  'invalid_authorization',
  'invalid_token',
  'token_expired',
  'token_lifetime_exceeded',
  'token_lease_mismatch',
  'lease_not_found',
  'verification_unavailable',
  'lease_inactive',
  'lease_expired',
  'consumer_mismatch',
  'quota_exhausted',
  'lease_service_mismatch',
  'rate_limited',
  'concurrent_limit_exceeded',
];

function createDenialCounters(): Record<FailureReason, number> {
  const counts = {} as Record<FailureReason, number>;
  for (const reason of FAILURE_REASONS) {
    counts[reason] = 0;
  }
  return counts;
}

export interface SafeTokenIdentifiers {
  leaseId?: string;
  consumer?: string;
}

export interface VerifyOptions {
  /**
   * Optional synchronous admission check invoked after authentication,
   * on-chain state, and quota checks pass, immediately before rate limiting
   * and consuming a call. Returning `false` denies the request with `429`
   * (`concurrent_limit_exceeded`) without charging quota or rate-limit tokens.
   */
  checkAdmitted?: (lease: LeaseState) => boolean;
}

export type VerificationResult =
  | {
      ok: true;
      lease: LeaseState;
      payload: SessionTokenPayload;
      /** Calls still available on this lease after the current one. */
      remainingCalls: number;
    }
  | {
      ok: false;
      status: 401 | 403 | 429 | 503;
      reason: FailureReason;
      message: string;
      retryAfter?: number;
      /** Safe lease identifier parsed or verified from the token/lease, when available. */
      leaseId?: string;
      /** Safe consumer public key parsed or verified from the token/lease, when available. */
      consumer?: string;
    };

export interface VerifierOptions {
  provider: LeaseStateProvider;
  /** How long a fetched lease state stays fresh. Defaults to 30s. */
  cacheTtlMs?: number;
  /** Share a pre-built cache (e.g. to reuse metrics) instead. */
  cache?: TtlCache<LeaseState>;
  /** Share a pre-built denial cache instead. */
  denialCache?: TtlCache<true>;
  maxCacheEntries?: number;
  /** Clock in milliseconds. Defaults to `Date.now`. */
  clock?: () => number;
  /** Allowed future drift for token `iat`, in seconds. Defaults to 60. */
  clockSkewSeconds?: number;
  /** Cap on tracked local counters. Defaults to 10 000. */
  maxCounters?: number;
  /**
   * Optional on-chain quota sink. When present, every served call is queued
   * for a `use_call` commit so `calls_used` on chain tracks real traffic.
   */
  quotaSink?: QuotaSink;
  /**
   * Optional service binding: when set, incoming leases must match this service ID.
   */
  serviceId?: string;
  /**
   * Optional per-lease rate limit in requests per minute (0 = disabled).
   */
  rateLimitPerMinute?: number;
}

export interface VerifierStats {
  cache: ReturnType<TtlCache<LeaseState>['stats']>;
  /** Stats for the terminal lease denial cache (cached LeaseNotFoundError outcomes). */
  denials: ReturnType<TtlCache<true>['stats']>;
  /** Count of denied verifications keyed by failure reason. */
  denialsByReason: Record<FailureReason, number>;
  rpcCalls: number;
  counters: number;
}

/** Result of clearing cached lease state through the admin flush hook. */
export interface CacheFlushResult {
  cacheEntries: number;
  denialEntries: number;
  inFlight: number;
}

const BEARER_PATTERN = /^Bearer[ \t]+([^,\s]+)$/i;
export const MAX_TOKEN_LIFETIME_SECONDS = 365 * 24 * 60 * 60;
export const DEFAULT_CLOCK_SKEW_SECONDS = 60;

/** Extracts the raw token from an `Authorization` header value. */
export function extractBearerToken(header: string | undefined | null): string | null {
  if (typeof header !== 'string') return null;
  const match = BEARER_PATTERN.exec(header.trim());
  return match?.[1] ?? null;
}

const MAX_SAFE_LEASE_ID_LENGTH = 128;

function isSafeLeaseId(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= MAX_SAFE_LEASE_ID_LENGTH &&
    !/\s/.test(value) &&
    !value.startsWith('kls1.')
  );
}

/**
 * Best-effort extraction of `lease_id` and `consumer` for structured denial
 * logs. Never throws on malformed input and never returns the raw token.
 */
export function extractSafeTokenIdentifiers(
  token: string | null | undefined,
): SafeTokenIdentifiers {
  if (typeof token !== 'string' || token.length === 0) return {};
  try {
    const { payload } = parseSessionToken(token);
    return {
      ...(isSafeLeaseId(payload.lease_id) ? { leaseId: payload.lease_id } : {}),
      consumer: payload.consumer,
    };
  } catch {
    return {};
  }
}

function nowSeconds(clock: () => number): number {
  return Math.floor(clock() / 1000);
}

export class LeaseVerifier {
  private readonly provider: LeaseStateProvider;
  private readonly cache: TtlCache<LeaseState>;
  /**
   * Denials for missing leases (LeaseNotFoundError) are cached for a short TTL
   * capped at min(cacheTtlMs, 5000) so unknown leases do not burn RPC quota.
   */
  private readonly denialCache: TtlCache<true>;
  readonly cacheTtlMs: number;
  readonly serviceId?: string | undefined;
  readonly rateLimitPerMinute: number;
  private readonly clock: () => number;
  private readonly clockSkewSeconds: number;
  private readonly maxCounters: number;
  private readonly quotaSink: QuotaSink | undefined;
  private readonly calls = new Map<string, number>();
  private readonly inFlight = new Map<string, Promise<LeaseState>>();
  /** Incremented on flush so pre-flush flights cannot repopulate the cache. */
  private cacheGeneration = 0;
  private readonly rateLimiter: LeaseRateLimiter;
  private readonly denialsByReason: Record<FailureReason, number> = createDenialCounters();
  private rpcCalls = 0;
  private rpcDown = false;

  constructor(options: VerifierOptions) {
    this.provider = options.provider;
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_TTL_MS;
    this.serviceId = options.serviceId;
    this.rateLimitPerMinute = Math.max(0, options.rateLimitPerMinute ?? 0);
    this.cache =
      options.cache ??
      new TtlCache<LeaseState>({
        ttlMs: this.cacheTtlMs,
        maxEntries: options.maxCacheEntries ?? 1_000,
        clock: options.clock ?? Date.now,
      });
    this.denialCache =
      options.denialCache ??
      new TtlCache<true>({
        ttlMs: Math.min(this.cacheTtlMs, 5_000),
        maxEntries: options.maxCacheEntries ?? 1_000,
        clock: options.clock ?? Date.now,
      });
    this.clock = options.clock ?? Date.now;
    this.rateLimiter = new LeaseRateLimiter({
      limitPerMinute: this.rateLimitPerMinute,
      clock: this.clock,
    });
    this.clockSkewSeconds = options.clockSkewSeconds ?? DEFAULT_CLOCK_SKEW_SECONDS;
    this.maxCounters = options.maxCounters ?? 10_000;
    this.quotaSink = options.quotaSink;
  }

  /**
   * Verifies an `Authorization: Bearer <lease_token>` header and, when allowed,
   * consumes one call from the lease's local quota.
   */
  async verifyAuthorization(
    header: string | undefined | null,
    options?: VerifyOptions,
  ): Promise<VerificationResult> {
    const token = extractBearerToken(header);
    if (token === null) {
      const missing = header === undefined || header === null;
      return this.deny(
        401,
        missing ? 'missing_token' : 'invalid_authorization',
        missing
          ? 'missing Authorization: Bearer <lease_token> header'
          : 'authorization header must contain exactly one Bearer token',
      );
    }
    return this.verify(token, options);
  }

  /** Verifies a raw session token and consumes a call when allowed. */
  async verify(token: string, options?: VerifyOptions): Promise<VerificationResult> {
    let payload: SessionTokenPayload;
    try {
      payload = verifySessionToken(token, {
        now: nowSeconds(this.clock),
        maxClockSkewSeconds: this.clockSkewSeconds,
      });
    } catch (error) {
      if (error instanceof TokenVerificationError) {
        const expired = error.code === 'token_expired' || error.code === 'token_not_yet_valid';
        return this.deny(
          401,
          expired ? 'token_expired' : 'invalid_token',
          error.code === 'token_not_yet_valid'
            ? 'session token is not valid yet: issued-at is in the future beyond allowed clock skew'
            : error.message,
          extractSafeTokenIdentifiers(token),
        );
      }
      throw error;
    }

    const tokenIds: SafeTokenIdentifiers = {
      ...(isSafeLeaseId(payload.lease_id) ? { leaseId: payload.lease_id } : {}),
      consumer: payload.consumer,
    };

    if (payload.exp - payload.iat > MAX_TOKEN_LIFETIME_SECONDS) {
      return this.deny(
        401,
        'token_lifetime_exceeded',
        `token lifetime exceeds the maximum of ${MAX_TOKEN_LIFETIME_SECONDS} seconds`,
        tokenIds,
      );
    }

    const nowSec = nowSeconds(this.clock);
    if (payload.iat > nowSec + this.clockSkewSeconds) {
      return this.deny(
        401,
        'token_expired',
        'session token is not valid yet: issued-at is in the future beyond allowed clock skew',
        tokenIds,
      );
    }

    let lease: LeaseState;
    try {
      lease = await this.resolveLease(payload.lease_id);
    } catch (error) {
      if (isLeaseNotFound(error)) {
        return this.deny(
          403,
          'lease_not_found',
          `lease ${payload.lease_id} does not exist on chain`,
          tokenIds,
        );
      }
      return this.deny(
        503,
        'verification_unavailable',
        `unable to verify lease ${payload.lease_id} over Soroban RPC`,
        tokenIds,
      );
    }

    if (this.serviceId !== undefined && lease.service !== this.serviceId) {
      return this.deny(
        403,
        'lease_service_mismatch',
        `lease is for service "${lease.service}", expected "${this.serviceId}"`,
        tokenIds,
      );
    }

    if (payload.consumer !== lease.consumer) {
      return this.deny(
        403,
        'consumer_mismatch',
        'token consumer does not own this lease',
        tokenIds,
      );
    }
    if (!lease.active) {
      return this.deny(403, 'lease_inactive', 'lease has been revoked', tokenIds);
    }
    if (lease.expiresAt <= nowSeconds(this.clock)) {
      return this.deny(403, 'lease_expired', 'lease has expired', tokenIds);
    }

    if (payload.exp !== lease.expiresAt) {
      return this.deny(
        403,
        'token_lease_mismatch',
        'token expiry does not match the lease expiry',
        tokenIds,
      );
    }

    const limit = lease.callsLimit;
    const used = Math.max(lease.callsUsed, this.localCalls(lease.leaseId));
    if (used >= limit) {
      return this.deny(
        403,
        'quota_exhausted',
        `lease quota exhausted (${limit} calls spent)`,
        tokenIds,
      );
    }

    if (options?.checkAdmitted && !options.checkAdmitted(lease)) {
      return this.deny(
        429,
        'concurrent_limit_exceeded',
        `too many concurrent requests for lease ${lease.leaseId}; retry shortly`,
        { retryAfter: 1, ...tokenIds },
      );
    }

    if (this.rateLimitPerMinute > 0) {
      const rateCheck = this.rateLimiter.check(lease.leaseId);
      if (!rateCheck.allowed) {
        return this.deny(
          429,
          'rate_limited',
          `rate limit of ${this.rateLimitPerMinute} req/min exceeded for lease ${lease.leaseId}`,
          { retryAfter: rateCheck.retryAfter, ...tokenIds },
        );
      }
    }

    await this.consume(lease.leaseId, used + 1);
    this.quotaSink?.record(lease.leaseId);
    return { ok: true, lease, payload, remainingCalls: limit - used - 1 };
  }

  /** Local calls consumed for a lease in this process. */
  localCalls(leaseId: string): number {
    return this.calls.get(leaseId) ?? 0;
  }

  /** Drops the local counter for a lease (admin/testing hook). */
  resetCalls(leaseId?: string): void {
    if (leaseId === undefined) {
      this.calls.clear();
      this.inFlight.clear();
      this.rateLimiter.reset();
    } else {
      this.calls.delete(leaseId);
      this.inFlight.delete(this.cacheKey(leaseId));
      this.rateLimiter.reset(leaseId);
    }
  }

  stats(): VerifierStats {
    return {
      cache: this.cache.stats(),
      denials: this.denialCache.stats(),
      denialsByReason: { ...this.denialsByReason },
      rpcCalls: this.rpcCalls,
      counters: this.calls.size,
    };
  }

  /**
   * Clears cached lease and denial state and resets in-flight entries. Any
   * fetch that started before the flush is not allowed to repopulate the
   * cache when it completes.
   */
  flushCache(): CacheFlushResult {
    const result: CacheFlushResult = {
      cacheEntries: this.cache.size,
      denialEntries: this.denialCache.size,
      inFlight: this.inFlight.size,
    };
    this.cacheGeneration += 1;
    this.cache.clear();
    this.denialCache.clear();
    this.inFlight.clear();
    return result;
  }

  private deny(
    status: 401 | 403 | 429 | 503,
    reason: FailureReason,
    message: string,
    extra: { retryAfter?: number; leaseId?: string; consumer?: string } = {},
  ): Extract<VerificationResult, { ok: false }> {
    this.denialsByReason[reason] += 1;
    return {
      ok: false,
      status,
      reason,
      message,
      ...(extra.retryAfter === undefined ? {} : { retryAfter: extra.retryAfter }),
      ...(extra.leaseId === undefined ? {} : { leaseId: extra.leaseId }),
      ...(extra.consumer === undefined ? {} : { consumer: extra.consumer }),
    };
  }

  /**
   * Reports whether the lease verifier has a cached, reachable state.
   */
  async isReady(): Promise<boolean> {
    if (typeof this.provider.isReady === 'function') {
      return this.provider.isReady();
    }
    return this.cache.size > 0 && !this.rpcDown;
  }

  private cacheKey(leaseId: string): string {
    return this.serviceId !== undefined ? `${this.serviceId}:${leaseId}` : leaseId;
  }

  private async resolveLease(leaseId: string): Promise<LeaseState> {
    const key = this.cacheKey(leaseId);
    const cached = this.cache.get(key);
    if (cached !== undefined) return cached;

    if (this.denialCache.get(key) !== undefined) {
      throw new LeaseNotFoundError(leaseId);
    }

    const inFlightPromise = this.inFlight.get(key);
    if (inFlightPromise !== undefined) {
      return inFlightPromise;
    }

    const generation = this.cacheGeneration;
    const flight = (async () => {
      this.rpcCalls += 1;
      try {
        const lease = await this.provider.getLeaseState(leaseId);
        this.rpcDown = false;
        if (generation === this.cacheGeneration) {
          // Never cache past the lease's own expiry; non-positive TTLs are not cached.
          const untilExpiryMs = lease.expiresAt * 1000 - this.clock();
          this.cache.set(key, lease, Math.min(this.cacheTtlMs, untilExpiryMs));
        }
        return lease;
      } catch (error) {
        if (isLeaseNotFound(error)) {
          if (generation === this.cacheGeneration) {
            this.denialCache.set(key, true, Math.min(this.cacheTtlMs, 5_000));
          }
        } else {
          this.rpcDown = true;
        }
        throw error;
      } finally {
        if (generation === this.cacheGeneration) {
          this.inFlight.delete(key);
        }
      }
    })();

    this.inFlight.set(key, flight);
    return flight;
  }

  private async consume(leaseId: string, used: number): Promise<void> {
    if (!this.calls.has(leaseId) && this.calls.size >= this.maxCounters) {
      const oldestEntry = this.calls.keys().next();
      if (!oldestEntry.done) {
        const oldestId = oldestEntry.value;
        if (this.quotaSink) {
          await this.quotaSink.flush();
          this.cache.delete(this.cacheKey(oldestId));
          this.calls.delete(oldestId);
        }
      }
    }
    this.calls.set(leaseId, used);
  }
}

function isLeaseNotFound(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const name = (error as { name?: unknown }).name;
  return name === 'LeaseNotFoundError';
}
