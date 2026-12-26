import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_ALLOWED_METHODS,
  KNOWN_HTTP_METHODS,
  buildProxyServer,
  type ProxyOptions,
} from './server.js';
import { LeaseVerifier } from './verifier.js';
import {
  ProxyConfigError,
  describeConfig,
  parseAllowedMethods,
  resolveConfig,
  startProxy,
} from './index.js';

const env = { KEYLEASE_UPSTREAM_URL: 'https://api.example.com' } as const;

function fixture(options: Partial<ProxyOptions> = {}) {
  const getLeaseState = vi.fn();
  const verifier = new LeaseVerifier({ provider: { getLeaseState } });
  const verify = vi.spyOn(verifier, 'verifyAuthorization').mockResolvedValue({
    ok: true,
    lease: { leaseId: 'lease-1' },
    remainingCalls: 9,
  } as never);
  const fetchImpl = vi.fn(async () => Response.json({ ok: true }));
  const app = buildProxyServer({
    upstream: 'https://api.example.com',
    verifier,
    fetchImpl: fetchImpl as unknown as typeof fetch,
    ...options,
  });
  return { app, verify, fetchImpl, getLeaseState };
}

const authorization = { authorization: 'Bearer token' };

describe('KEYLEASE_ALLOWED_METHODS parsing (#202)', () => {
  it('defaults to GET, POST, PUT, PATCH and DELETE when unset or blank', () => {
    expect(DEFAULT_ALLOWED_METHODS).toEqual(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
    expect(parseAllowedMethods(undefined)).toEqual(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
    expect(parseAllowedMethods('')).toEqual(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
    expect(parseAllowedMethods('   ')).toEqual(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
    expect(resolveConfig(env).allowedMethods).toEqual(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
  });

  it('normalises case and whitespace to upper case and drops duplicates', () => {
    expect(parseAllowedMethods('get, Post ,PUT')).toEqual(['GET', 'POST', 'PUT']);
    expect(parseAllowedMethods('get,GET,Get')).toEqual(['GET']);
    expect(resolveConfig({ ...env, KEYLEASE_ALLOWED_METHODS: 'get,post' }).allowedMethods).toEqual([
      'GET',
      'POST',
    ]);
  });

  it('accepts every known method token', () => {
    expect(parseAllowedMethods(KNOWN_HTTP_METHODS.join(','))).toEqual([...KNOWN_HTTP_METHODS]);
  });

  it.each(['TRACE', 'CONNECT', 'FOO', 'GET,TRACE', 'get post', 'GET;POST', 'G*T'])(
    'rejects the unknown method list %j, naming the setting',
    (raw) => {
      expect(() => parseAllowedMethods(raw)).toThrow(ProxyConfigError);
      expect(() => resolveConfig({ ...env, KEYLEASE_ALLOWED_METHODS: raw })).toThrow(
        /KEYLEASE_ALLOWED_METHODS/,
      );
    },
  );

  it.each(['GET,', ',GET', 'GET,,POST'])('rejects the empty entry in %j', (raw) => {
    expect(() => parseAllowedMethods(raw)).toThrow(/empty entry/);
  });

  it('names the offending token and the accepted ones', () => {
    expect(() => parseAllowedMethods('GET,trace')).toThrow(/unknown method "TRACE"/);
    expect(() => parseAllowedMethods('FOO')).toThrow(/GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS/);
  });

  it('shows up in the startup configuration log', () => {
    const config = resolveConfig({ ...env, KEYLEASE_ALLOWED_METHODS: 'get' });
    expect(describeConfig(config).allowedMethods).toEqual(['GET']);
  });
});

describe('method allowlist at the proxy (#202)', () => {
  it.each(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const)(
    'forwards %s by default',
    async (method) => {
      const f = fixture();
      try {
        const res = await f.app.inject({ method, url: '/v1/weather', headers: authorization });
        expect(res.statusCode).toBe(200);
        expect(f.verify).toHaveBeenCalledTimes(1);
        expect(f.fetchImpl).toHaveBeenCalledTimes(1);
      } finally {
        await f.app.close();
      }
    },
  );

  it.each(['TRACE', 'QUERY'] as const)(
    'answers %s with 405 and an Allow header, without verifying or forwarding',
    async (method) => {
      const f = fixture();
      try {
        const res = await f.app.inject({
          method,
          url: '/v1/weather',
          headers: { ...authorization, 'content-type': 'application/octet-stream' },
          payload: method === 'QUERY' ? 'x' : undefined,
        });
        expect(res.statusCode).toBe(405);
        expect(res.headers.allow).toBe('GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS');
        expect(res.json()).toEqual({
          error: 'method_not_allowed',
          message: `method ${method} is not allowed; allowed methods: GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS`,
        });
        expect(f.verify).not.toHaveBeenCalled();
        expect(f.getLeaseState).not.toHaveBeenCalled();
        expect(f.fetchImpl).not.toHaveBeenCalled();
      } finally {
        await f.app.close();
      }
    },
  );

  it('checks the method before the token: an unauthenticated TRACE is 405, not 401', async () => {
    const f = fixture();
    try {
      const res = await f.app.inject({ method: 'TRACE', url: '/v1/weather' });
      expect(res.statusCode).toBe(405);
    } finally {
      await f.app.close();
    }
  });

  it('blocks a method that is left out of the allowlist before verification', async () => {
    const f = fixture({ allowedMethods: ['GET'] });
    try {
      const post = await f.app.inject({
        method: 'POST',
        url: '/v1/weather',
        headers: authorization,
        payload: 'x',
      });
      expect(post.statusCode).toBe(405);
      expect(post.headers.allow).toBe('GET, HEAD, OPTIONS');
      expect(f.verify).not.toHaveBeenCalled();
      expect(f.fetchImpl).not.toHaveBeenCalled();

      const get = await f.app.inject({ method: 'GET', url: '/v1/weather', headers: authorization });
      expect(get.statusCode).toBe(200);
      expect(f.verify).toHaveBeenCalledTimes(1);
    } finally {
      await f.app.close();
    }
  });

  it('accepts lower-case method names in the option', async () => {
    const f = fixture({ allowedMethods: ['post'] });
    try {
      const post = await f.app.inject({ method: 'POST', url: '/', headers: authorization });
      expect(post.statusCode).toBe(200);
      const get = await f.app.inject({ method: 'GET', url: '/', headers: authorization });
      expect(get.statusCode).toBe(405);
      expect(get.headers.allow).toBe('POST, OPTIONS');
    } finally {
      await f.app.close();
    }
  });

  it('lets HEAD follow GET: allowed with GET, refused without it', async () => {
    const withGet = fixture({ allowedMethods: ['GET'] });
    try {
      const res = await withGet.app.inject({ method: 'HEAD', url: '/v1/weather', headers: authorization });
      expect(res.statusCode).toBe(200);
      expect(withGet.verify).toHaveBeenCalledTimes(1);
    } finally {
      await withGet.app.close();
    }

    const withoutGet = fixture({ allowedMethods: ['POST'] });
    try {
      const res = await withoutGet.app.inject({ method: 'HEAD', url: '/v1/weather', headers: authorization });
      expect(res.statusCode).toBe(405);
      expect(res.headers.allow).toBe('POST, OPTIONS');
      expect(withoutGet.verify).not.toHaveBeenCalled();
    } finally {
      await withoutGet.app.close();
    }
  });

  it('lets an explicit HEAD entry allow HEAD on its own', async () => {
    const f = fixture({ allowedMethods: ['HEAD'] });
    try {
      // Fastify only exposes HEAD alongside a GET route, which the proxy always has;
      // the handler is what decides, so an explicit entry is enough.
      const res = await f.app.inject({ method: 'HEAD', url: '/v1/weather', headers: authorization });
      expect(res.statusCode).toBe(200);
      const get = await f.app.inject({ method: 'GET', url: '/v1/weather', headers: authorization });
      expect(get.statusCode).toBe(405);
      expect(get.headers.allow).toBe('HEAD, OPTIONS');
    } finally {
      await f.app.close();
    }
  });

  it('keeps OPTIONS reachable whatever the list says: a preflight is still answered', async () => {
    const f = fixture({ allowedMethods: ['GET'], cors: { allowedOrigins: ['https://app.example.com'] } });
    try {
      const res = await f.app.inject({
        method: 'OPTIONS',
        url: '/v1/weather',
        headers: { origin: 'https://app.example.com', 'access-control-request-method': 'GET' },
      });
      expect(res.statusCode).toBe(204);
      expect(f.verify).not.toHaveBeenCalled();
    } finally {
      await f.app.close();
    }
  });

  it('keeps plain OPTIONS on the old path: it needs a token and is not a 405', async () => {
    const getLeaseState = vi.fn();
    const verifier = new LeaseVerifier({ provider: { getLeaseState } });
    const app = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier,
      allowedMethods: ['GET'],
    });
    try {
      const res = await app.inject({ method: 'OPTIONS', url: '/v1/weather' });
      expect(res.statusCode).toBe(401);
      expect(res.json().error).toBe('missing_token');
    } finally {
      await app.close();
    }
  });

  it('renders the 405 as problem+json when that mode is on', async () => {
    const f = fixture({ allowedMethods: ['GET'], problemJson: true });
    try {
      const res = await f.app.inject({ method: 'DELETE', url: '/v1/weather', headers: authorization });
      expect(res.statusCode).toBe(405);
      expect(res.headers['content-type']).toContain('application/problem+json');
      expect(res.json()).toMatchObject({
        status: 405,
        title: 'Method not allowed',
        detail: 'method DELETE is not allowed; allowed methods: GET, HEAD, OPTIONS',
      });
    } finally {
      await f.app.close();
    }
  });

  it('still adds CORS headers to a 405 so a browser can read it', async () => {
    const f = fixture({ allowedMethods: ['GET'], cors: { allowedOrigins: ['https://app.example.com'] } });
    try {
      const res = await f.app.inject({
        method: 'DELETE',
        url: '/v1/weather',
        headers: { ...authorization, origin: 'https://app.example.com' },
      });
      expect(res.statusCode).toBe(405);
      expect(res.headers['access-control-allow-origin']).toBe('https://app.example.com');
    } finally {
      await f.app.close();
    }
  });

  it('counts the refusal as its own outcome, not as an allowed request', async () => {
    const f = fixture({ allowedMethods: ['GET'], metricsEnabled: true });
    try {
      await f.app.inject({ method: 'DELETE', url: '/v1/weather', headers: authorization });
      const metrics = await f.app.inject({ method: 'GET', url: '/metrics' });
      expect(metrics.body).toMatch(/outcome="method_not_allowed"[^\n]* 1\b/);
      expect(metrics.body).not.toMatch(/outcome="allowed"[^\n]* [1-9]/);
    } finally {
      await f.app.close();
    }
  });

  it('does not touch /healthz or /readyz', async () => {
    const f = fixture({ allowedMethods: ['POST'] });
    try {
      expect((await f.app.inject({ method: 'GET', url: '/healthz' })).statusCode).toBe(200);
    } finally {
      await f.app.close();
    }
  });
});

describe('KEYLEASE_ALLOWED_METHODS through startProxy (#202)', () => {
  it('reaches the running server: an unlisted method is refused with 405 before any RPC call', async () => {
    const running = await startProxy({
      KEYLEASE_UPSTREAM_URL: 'https://api.example.com',
      KEYLEASE_CONTRACT_ID: 'CC2YHTV3ZOFZJGQ5ACJAZRY46JDAF4ZUWOBMFZTSMQAFIW4UOXDA3KRC',
      // Nothing listens here; a 405 proves the request never reached verification.
      KEYLEASE_RPC_URL: 'http://127.0.0.1:9',
      KEYLEASE_ALLOWED_METHODS: 'get',
      HOST: '127.0.0.1',
      PORT: '0',
    });
    try {
      const refused = await fetch(`${running.url}/v1/weather`, {
        method: 'POST',
        headers: { authorization: 'Bearer token' },
        body: 'x',
      });
      expect(refused.status).toBe(405);
      expect(refused.headers.get('allow')).toBe('GET, HEAD, OPTIONS');
      expect(await refused.json()).toMatchObject({ error: 'method_not_allowed' });
    } finally {
      await running.close();
    }
  }, 20_000);
});
