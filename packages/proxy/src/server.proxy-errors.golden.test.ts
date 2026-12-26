import { readFileSync } from 'node:fs';
import type { Socket } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import type { LeaseVerifier } from './verifier.js';
import { buildProxyServer, proxyClientErrorHandler } from './server.js';

interface GoldenProxyError {
  name: string;
  status: number;
  body: {
    error: string;
    message: string;
  };
  headers: Record<string, string>;
}

const cases = JSON.parse(
  readFileSync(new URL('../test/golden/proxy-errors.json', import.meta.url), 'utf8'),
) as GoldenProxyError[];

const REQUEST_ID = 'proxy-golden-001';

function makeVerifier(ready = true): LeaseVerifier {
  return {
    cacheTtlMs: 30_000,
    serviceId: 'weather-api',
    verifyAuthorization: async () => ({
      ok: true as const,
      lease: { leaseId: 'lease-1' },
      remainingCalls: 9,
    }),
    isReady: async () => ready,
    stats: () => ({
      cacheHits: 0,
      cacheMisses: 0,
      cacheSize: 0,
    }),
  } as unknown as LeaseVerifier;
}

describe('proxy-generated error golden responses', () => {
  it.each(cases.filter((scenario) => !['method_not_allowed', 'payload_too_large', 'overloaded', 'upstream_unavailable', 'internal_server_error'].includes(scenario.name)))('$name matches its golden response', async (scenario) => {
    const fetchImpl: typeof fetch = async () => {
      if (scenario.name === 'bad_gateway') {
        throw new Error('simulated upstream connection failure');
      }

      if (scenario.name === 'gateway_timeout') {
        const error = new Error('simulated upstream timeout');
        error.name = 'TimeoutError';
        throw error;
      }

      return Response.json({ ok: true });
    };

    const app = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier: makeVerifier(scenario.name !== 'verification_unavailable_readyz'),
      fetchImpl,
    });

    try {
      const response = await app.inject({
        method: 'GET',
        url:
          scenario.name === 'verification_unavailable_readyz'
            ? '/readyz'
            : scenario.name === 'upgrade_required'
              ? '/socket'
              : '/v1/golden-test',
        headers: {
          'x-request-id': REQUEST_ID,
          ...(scenario.name === 'upgrade_required'
            ? {
                connection: 'keep-alive, Upgrade',
                upgrade: 'websocket',
              }
            : scenario.name === 'verification_unavailable_readyz'
              ? {}
              : { authorization: 'Bearer golden-test-token' }),
        },
      });

      expect(response.statusCode).toBe(scenario.status);
      expect(response.headers).toMatchObject(scenario.headers);
      expect(response.headers['x-request-id']).toBe(REQUEST_ID);
      expect(response.json()).toEqual(scenario.body);
    } finally {
      await app.close();
    }
  });

  it('matches the golden 405 method-not-allowed response', async () => {
    const app = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier: makeVerifier(),
      fetchImpl: async () => Response.json({ ok: true }),
    });

    try {
      const response = await app.inject({
        method: 'TRACE',
        url: '/v1/golden-test',
        headers: { 'x-request-id': REQUEST_ID, authorization: 'Bearer golden-test-token' },
      });

      const scenario = cases.find((item) => item.name === 'method_not_allowed');
      expect(scenario).toBeDefined();
      expect(response.statusCode).toBe(scenario!.status);
      expect(response.headers).toMatchObject(scenario!.headers);
      expect(response.headers['x-request-id']).toBe(REQUEST_ID);
      expect(response.json()).toEqual(scenario!.body);
    } finally {
      await app.close();
    }
  });

  it('matches the golden 413 payload-too-large response', async () => {
    const app = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier: makeVerifier(),
      fetchImpl: async () => Response.json({ ok: true }),
      maxBodyBytes: 10,
    });

    try {
      const response = await app.inject({
        method: 'POST',
        url: '/v1/upload',
        headers: {
          'x-request-id': REQUEST_ID,
          authorization: 'Bearer golden-test-token',
          'content-type': 'text/plain',
        },
        payload: 'this body is too large',
      });

      const scenario = cases.find((item) => item.name === 'payload_too_large');
      expect(scenario).toBeDefined();
      expect(response.statusCode).toBe(scenario!.status);
      expect(response.headers).toMatchObject(scenario!.headers);
      expect(response.headers['x-request-id']).toBe(REQUEST_ID);
      expect(response.json()).toEqual(scenario!.body);
      expect(response.headers['cache-control']).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it('matches the golden 503 overloaded response', async () => {
    let releaseFetch!: (response: Response) => void;
    let markFetchStarted!: () => void;

    const fetchStarted = new Promise<void>((resolve) => {
      markFetchStarted = resolve;
    });

    const app = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier: makeVerifier(),
      maxInFlight: 1,
      fetchImpl: async () => {
        markFetchStarted();
        return await new Promise<Response>((resolve) => {
          releaseFetch = resolve;
        });
      },
    });

    let firstRequest: Promise<Awaited<ReturnType<typeof app.inject>>> | undefined;

    try {
      firstRequest = app.inject({
        method: 'GET',
        url: '/v1/golden-test',
        headers: {
          'x-request-id': REQUEST_ID,
          authorization: 'Bearer golden-test-token',
        },
      });

      await fetchStarted;

      const response = await app.inject({
        method: 'GET',
        url: '/v1/golden-test',
        headers: {
          'x-request-id': REQUEST_ID,
          authorization: 'Bearer golden-test-token',
        },
      });

      const scenario = cases.find((item) => item.name === 'overloaded');
      expect(scenario).toBeDefined();
      expect(response.statusCode).toBe(scenario!.status);
      expect(response.headers).toMatchObject(scenario!.headers);
      expect(response.headers['x-request-id']).toBe(REQUEST_ID);
      expect(response.json()).toEqual(scenario!.body);
    } finally {
      if (releaseFetch) {
        releaseFetch(Response.json({ ok: true }));
      }
      if (firstRequest) {
        await firstRequest;
      }
      await app.close();
    }
  });

  it('matches the golden 503 upstream circuit-breaker response', async () => {
    const app = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier: makeVerifier(),
      circuitBreakerThreshold: 1,
      circuitBreakerCooldownMs: 10_000,
      clock: () => 1_000,
      fetchImpl: async () => {
        throw new Error('simulated upstream connection failure');
      },
    });

    try {
      const headers = {
        'x-request-id': REQUEST_ID,
        authorization: 'Bearer golden-test-token',
      };

      const first = await app.inject({
        method: 'GET',
        url: '/v1/golden-test',
        headers,
      });
      expect(first.statusCode).toBe(502);

      const response = await app.inject({
        method: 'GET',
        url: '/v1/golden-test',
        headers,
      });

      const scenario = cases.find((item) => item.name === 'upstream_unavailable');
      expect(scenario).toBeDefined();
      expect(response.statusCode).toBe(scenario!.status);
      expect(response.headers).toMatchObject(scenario!.headers);
      expect(response.headers['x-request-id']).toBe(REQUEST_ID);
      expect(response.json()).toEqual(scenario!.body);
    } finally {
      await app.close();
    }
  });

  it('matches the golden 500 internal-server-error response', async () => {
    const verifier = {
      ...makeVerifier(),
      verifyAuthorization: async () => {
        throw new Error('simulated unexpected verifier failure');
      },
    } as unknown as LeaseVerifier;

    const app = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier,
      fetchImpl: async () => Response.json({ ok: true }),
    });

    try {
      const response = await app.inject({
        method: 'GET',
        url: '/v1/golden-test',
        headers: {
          'x-request-id': REQUEST_ID,
          authorization: 'Bearer golden-test-token',
        },
      });

      const scenario = cases.find((item) => item.name === 'internal_server_error');
      expect(scenario).toBeDefined();
      expect(response.statusCode).toBe(scenario!.status);
      expect(response.headers).toMatchObject(scenario!.headers);
      expect(response.headers['x-request-id']).toBe(REQUEST_ID);
      expect(response.json()).toEqual(scenario!.body);
    } finally {
      await app.close();
    }
  });

});


interface GoldenClientError {
  name: string;
  code: string;
  status: number;
  reason: string;
  body: Record<string, unknown>;
}

const clientErrorCases = JSON.parse(
  readFileSync(new URL('../test/golden/client-errors.json', import.meta.url), 'utf8'),
) as GoldenClientError[];

describe('raw client-error golden responses', () => {
  it.each(clientErrorCases)('$name matches its golden response', (scenario) => {
    const writes: string[] = [];
    const destroy = vi.fn();
    const socket = {
      writable: true,
      destroyed: false,
      write: (chunk: string) => {
        writes.push(chunk);
        return true;
      },
      destroy,
    } as unknown as Socket;

    const error = Object.assign(new Error('simulated client error'), {
      code: scenario.code,
    });

    proxyClientErrorHandler(error, socket);

    const payload = JSON.stringify(scenario.body);
    const expectedResponse =
      `HTTP/1.1 ${scenario.status} ${scenario.reason}\r\n` +
      `Content-Length: ${Buffer.byteLength(payload)}\r\n` +
      'Content-Type: application/json; charset=utf-8\r\n' +
      'Connection: close\r\n\r\n' +
      payload;

    expect(writes).toEqual([expectedResponse]);
    expect(destroy).toHaveBeenCalledWith(error);
  });
});
