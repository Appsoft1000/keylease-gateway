import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { LeaseVerifier } from './verifier.js';
import { buildProxyServer } from './server.js';

interface GoldenDenial {
  reason: string;
  status: number;
  message: string;
  retryAfter?: number;
}

const cases = JSON.parse(
  readFileSync(new URL('../test/golden/verifier-denials.json', import.meta.url), 'utf8'),
) as GoldenDenial[];

const REQUEST_ID = 'golden-test-001';

describe('proxy verifier denial golden responses', () => {
  it.each(cases)('$reason returns its golden response', async (scenario) => {
    const verifier = {
      cacheTtlMs: 30_000,
      serviceId: 'weather-api',
      verifyAuthorization: async () => ({
        ok: false as const,
        status: scenario.status,
        reason: scenario.reason,
        message: scenario.message,
        ...(scenario.retryAfter === undefined
          ? {}
          : { retryAfter: scenario.retryAfter }),
      }),
      isReady: async () => true,
      stats: () => ({
        cacheHits: 0,
        cacheMisses: 0,
        cacheSize: 0,
      }),
    } as unknown as LeaseVerifier;

    const app = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier,
      fetchImpl: async () => {
        throw new Error('Upstream must not be called for a denied request');
      },
    });

    try {
      const response = await app.inject({
        method: 'GET',
        url: '/v1/golden-test',
        headers: {
          'x-request-id': REQUEST_ID,
        },
      });

      expect(response.statusCode).toBe(scenario.status);

      expect(response.headers).toMatchObject({
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-request-id': REQUEST_ID,
      });

      const expectedRetryAfter =
        scenario.status === 503
          ? '30'
          : scenario.status === 429 && scenario.retryAfter !== undefined
            ? String(scenario.retryAfter)
            : undefined;

      if (expectedRetryAfter === undefined) {
        expect(response.headers['retry-after']).toBeUndefined();
      } else {
        expect(response.headers['retry-after']).toBe(expectedRetryAfter);
      }

      expect(response.json()).toEqual({
        error: scenario.reason,
        message: scenario.message,
      });
    } finally {
      await app.close();
    }
  });
});
