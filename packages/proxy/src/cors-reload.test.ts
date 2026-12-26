import { EventEmitter } from 'node:events';
import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { buildProxyServer, setProxyCors, type ProxyOptions } from './server.js';
import { LeaseVerifier } from './verifier.js';
import {
  ProxyConfigError,
  attachCorsReloadHandler,
  resolveConfig,
  resolveCorsConfig,
  startProxy,
  type ProxyEnv,
} from './index.js';

const baseEnv = { KEYLEASE_UPSTREAM_URL: 'https://api.example.com' } as const;

function fixture(options: Partial<ProxyOptions> = {}) {
  const verifier = new LeaseVerifier({ provider: { getLeaseState: vi.fn() } });
  vi.spyOn(verifier, 'verifyAuthorization').mockResolvedValue({
    ok: true,
    lease: { leaseId: 'lease-1' },
    remainingCalls: 9,
  } as never);
  return buildProxyServer({
    upstream: 'https://api.example.com',
    verifier,
    fetchImpl: (async () => Response.json({ ok: true })) as unknown as typeof fetch,
    ...options,
  });
}

const preflight = (origin: string, headers = 'authorization') => ({
  method: 'OPTIONS' as const,
  url: '/v1/weather',
  headers: {
    origin,
    'access-control-request-method': 'GET',
    'access-control-request-headers': headers,
  },
});

describe('setProxyCors (#204)', () => {
  it('swaps origins and headers for the next request without a restart', async () => {
    const app = fixture({
      cors: { allowedOrigins: ['https://old.example.com'], allowedHeaders: ['authorization'] },
    });
    try {
      const before = await app.inject(preflight('https://old.example.com'));
      expect(before.headers['access-control-allow-origin']).toBe('https://old.example.com');
      expect(before.headers['access-control-allow-headers']).toBe('authorization');

      setProxyCors(app, {
        allowedOrigins: ['https://new.example.com'],
        allowedHeaders: ['authorization', 'x-custom'],
      });

      const old = await app.inject(preflight('https://old.example.com'));
      expect(old.headers['access-control-allow-origin']).toBeUndefined();
      const next = await app.inject(preflight('https://new.example.com', 'x-custom'));
      expect(next.headers['access-control-allow-origin']).toBe('https://new.example.com');
      expect(next.headers['access-control-allow-headers']).toBe('authorization, x-custom');
    } finally {
      await app.close();
    }
}, 20_000);

  it('applies to ordinary responses too, not just preflights', async () => {
    const app = fixture({ cors: { allowedOrigins: ['https://old.example.com'] } });
    try {
      const call = (origin: string) =>
        app.inject({
          method: 'GET',
          url: '/v1/weather',
          headers: { origin, authorization: 'Bearer token' },
        });
      expect((await call('https://new.example.com')).headers['access-control-allow-origin']).toBeUndefined();
      setProxyCors(app, { allowedOrigins: ['https://new.example.com'] });
      expect((await call('https://new.example.com')).headers['access-control-allow-origin']).toBe(
        'https://new.example.com',
      );
    } finally {
      await app.close();
    }
  });

  it('does not drop a request that is in flight while the policy changes', async () => {
    let release!: (response: Response) => void;
    let started!: () => void;
    const fetchStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const app = fixture({
      cors: { allowedOrigins: ['https://old.example.com'] },
      fetchImpl: (async () => {
        started();
        return await new Promise<Response>((resolve) => {
          release = resolve;
        });
      }) as unknown as typeof fetch,
    });
    try {
      const inFlight = app.inject({
        method: 'GET',
        url: '/v1/weather',
        headers: { origin: 'https://old.example.com', authorization: 'Bearer token' },
      });
      await fetchStarted;
      setProxyCors(app, { allowedOrigins: ['https://new.example.com'] });
      release(Response.json({ ok: true }));
      const res = await inFlight;
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ ok: true });
    } finally {
      await app.close();
    }
  });

  it('rejects an invalid policy before changing anything', async () => {
    const app = fixture({ cors: { allowedOrigins: ['https://old.example.com'] } });
    try {
      expect(() =>
        setProxyCors(app, { allowedOrigins: ['*'], allowCredentials: true }),
      ).toThrow(/wildcard/);
      const res = await app.inject(preflight('https://old.example.com'));
      expect(res.headers['access-control-allow-origin']).toBe('https://old.example.com');
    } finally {
      await app.close();
    }
  });

  it('refuses a server that was not built by buildProxyServer', async () => {
    const other = Fastify();
    try {
      expect(() => setProxyCors(other, { allowedOrigins: ['https://a.example.com'] })).toThrow(
        /buildProxyServer/,
      );
    } finally {
      await other.close();
    }
  });
});

describe('resolveCorsConfig (#204)', () => {
  it('is exactly the cors part of resolveConfig', () => {
    const env = {
      ...baseEnv,
      KEYLEASE_CORS_ALLOWED_ORIGINS: 'https://a.example.com, https://b.example.com/',
      KEYLEASE_CORS_ALLOWED_HEADERS: 'Authorization, X-Custom',
      KEYLEASE_CORS_ALLOW_CREDENTIALS: 'true',
      KEYLEASE_CORS_MAX_AGE_SECONDS: '42',
    };
    expect(resolveCorsConfig(env)).toEqual(resolveConfig(env).cors);
  });

  it('reads every CORS setting', () => {
    expect(
      resolveCorsConfig({
        KEYLEASE_CORS_ALLOWED_ORIGINS: 'https://a.example.com',
        KEYLEASE_CORS_ALLOWED_HEADERS: 'Authorization, X-Custom',
        KEYLEASE_CORS_ALLOW_CREDENTIALS: 'true',
        KEYLEASE_CORS_MAX_AGE_SECONDS: '42',
      }),
    ).toMatchObject({
      allowedOrigins: ['https://a.example.com'],
      allowedHeaders: ['authorization', 'x-custom'],
      allowCredentials: true,
      maxAgeSeconds: 42,
    });
    expect(() => resolveCorsConfig({ KEYLEASE_CORS_ALLOW_CREDENTIALS: 'true' })).toThrow(/explicit/);
  });

  it('needs nothing but the CORS settings, so a reload does not depend on unrelated config', () => {
    expect(resolveCorsConfig({}).allowedOrigins).toEqual(['*']);
    expect(() => resolveCorsConfig({ KEYLEASE_CORS_ALLOWED_ORIGINS: 'nope' })).toThrow(ProxyConfigError);
  });
});

describe('attachCorsReloadHandler (#204)', () => {
  function harness(initial: ProxyEnv = {}) {
    const proc = new EventEmitter();
    const env: ProxyEnv = { ...initial };
    const applied: unknown[] = [];
    const info = vi.fn();
    const warn = vi.fn();
    const detach = attachCorsReloadHandler({
      readEnv: () => env,
      apply: (cors) => applied.push(cors),
      logger: { info, warn },
      processObj: proc,
    });
    return { proc, env, applied, info, warn, detach };
  }

  it('listens for SIGHUP only', () => {
    const h = harness();
    expect(h.proc.listenerCount('SIGHUP')).toBe(1);
    expect(h.proc.eventNames()).toEqual(['SIGHUP']);
  });

  it('applies freshly parsed CORS values on SIGHUP and logs them', () => {
    const h = harness({ KEYLEASE_CORS_ALLOWED_ORIGINS: 'https://old.example.com' });
    h.env.KEYLEASE_CORS_ALLOWED_ORIGINS = 'https://new.example.com';
    h.env.KEYLEASE_CORS_ALLOWED_HEADERS = 'authorization, x-custom';
    h.proc.emit('SIGHUP');

    expect(h.applied).toHaveLength(1);
    expect(h.applied[0]).toMatchObject({
      allowedOrigins: ['https://new.example.com'],
      allowedHeaders: ['authorization', 'x-custom'],
    });
    expect(h.info).toHaveBeenCalledTimes(1);
    expect(h.warn).not.toHaveBeenCalled();
  });

  it('keeps the old policy and logs the reason when the new values are invalid', () => {
    const h = harness({ KEYLEASE_CORS_ALLOWED_ORIGINS: 'https://old.example.com' });
    h.env.KEYLEASE_CORS_ALLOWED_ORIGINS = 'not-an-origin';
    h.proc.emit('SIGHUP');

    expect(h.applied).toHaveLength(0);
    expect(h.info).not.toHaveBeenCalled();
    expect(h.warn).toHaveBeenCalledTimes(1);
    const [fields, message] = h.warn.mock.calls[0]!;
    expect(String((fields as { err: string }).err)).toContain('KEYLEASE_CORS_ALLOWED_ORIGINS');
    expect(message).toContain('keeping the previous policy');
  });

  it('does not apply a policy when apply itself refuses it, and recovers on the next valid reload', () => {
    const proc = new EventEmitter();
    const env: ProxyEnv = { KEYLEASE_CORS_ALLOWED_ORIGINS: 'https://one.example.com' };
    const apply = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error('refused');
      })
      .mockImplementation(() => {});
    const warn = vi.fn();
    const info = vi.fn();
    attachCorsReloadHandler({ readEnv: () => env, apply, logger: { info, warn }, processObj: proc });

    proc.emit('SIGHUP');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(info).not.toHaveBeenCalled();
    proc.emit('SIGHUP');
    expect(info).toHaveBeenCalledTimes(1);
  });

  it('recovers after an invalid reload once the environment is fixed', () => {
    const h = harness();
    h.env.KEYLEASE_CORS_ALLOWED_ORIGINS = 'bad';
    h.proc.emit('SIGHUP');
    h.env.KEYLEASE_CORS_ALLOWED_ORIGINS = 'https://good.example.com';
    h.proc.emit('SIGHUP');
    expect(h.warn).toHaveBeenCalledTimes(1);
    expect(h.applied).toHaveLength(1);
  });

  it('detaches the listener', () => {
    const h = harness();
    h.detach();
    expect(h.proc.listenerCount('SIGHUP')).toBe(0);
    h.proc.emit('SIGHUP');
    expect(h.applied).toHaveLength(0);
    expect(h.info).not.toHaveBeenCalled();
  });
});

describe('SIGHUP reload through startProxy (#204)', () => {
  it('swaps CORS on a running server, keeps the old policy on a bad reload, and detaches on close', async () => {
    const env: ProxyEnv = {
      KEYLEASE_UPSTREAM_URL: 'https://api.example.com',
      KEYLEASE_CONTRACT_ID: 'CC2YHTV3ZOFZJGQ5ACJAZRY46JDAF4ZUWOBMFZTSMQAFIW4UOXDA3KRC',
      KEYLEASE_RPC_URL: 'http://127.0.0.1:9',
      KEYLEASE_CORS_ALLOWED_ORIGINS: 'https://old.example.com',
      HOST: '127.0.0.1',
      PORT: '0',
    };
    const listenersBefore = process.listenerCount('SIGHUP');
    const running = await startProxy(env);
    const allowedOrigin = async (origin: string) => {
      const res = await fetch(`${running.url}/v1/weather`, {
        method: 'OPTIONS',
        headers: { origin, 'access-control-request-method': 'GET' },
      });
      return res.headers.get('access-control-allow-origin');
    };
    try {
      expect(process.listenerCount('SIGHUP')).toBe(listenersBefore + 1);
      expect(await allowedOrigin('https://old.example.com')).toBe('https://old.example.com');

      env.KEYLEASE_CORS_ALLOWED_ORIGINS = 'https://new.example.com';
      process.emit('SIGHUP');
      expect(await allowedOrigin('https://new.example.com')).toBe('https://new.example.com');
      expect(await allowedOrigin('https://old.example.com')).toBeNull();

      env.KEYLEASE_CORS_ALLOWED_ORIGINS = 'not-an-origin';
      process.emit('SIGHUP');
      expect(await allowedOrigin('https://new.example.com')).toBe('https://new.example.com');
    } finally {
      await running.close();
    }
    expect(process.listenerCount('SIGHUP')).toBe(listenersBefore);
  }, 30_000);
});
