import { Keypair } from '@stellar/stellar-sdk';
import { describe, expect, it, vi } from 'vitest';
import { mintSessionToken } from '../token.js';
import { LeaseNotFoundError, type LeaseState } from '../client/soroban.js';
import { SessionStoreError, type LeaseSession, type SessionStore } from './lease.js';
import type { CliIo } from '../index.js';
import {
  mapWithConcurrency,
  selectSessionsForSummary,
  statusCommand,
  type LeaseStateProvider,
  type StatusAllSummary,
  type StatusArgs,
} from './status.js';

const NOW = 1_700_000_000;
const consumer = Keypair.random();

function captureIo(): { io: CliIo; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      out: (line = '') => out.push(line),
      err: (line = '') => err.push(line),
    },
  };
}

function makeLease(overrides: Partial<LeaseState> = {}): LeaseState {
  return {
    leaseId: '42',
    service: 'weather-api',
    provider: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    consumer: consumer.publicKey(),
    callsLimit: 10,
    callsUsed: 4,
    expiresAt: NOW + 600,
    active: true,
    settled: false,
    pricePaid: 10_000,
    ...overrides,
  };
}

function token(): string {
  return mintSessionToken({
    leaseId: '42',
    consumerSecret: consumer.secret(),
    issuedAt: NOW - 10,
    expiresAt: NOW + 300,
  });
}

function args(value: string, json = false): StatusArgs {
  return { token: value, checkChain: true, json };
}

describe('statusCommand --check-chain', () => {
  it('shows on-chain spend and per-call cost for --lease in text and JSON', async () => {
    const state = makeLease();
    const provider = { getLeaseState: vi.fn(async () => state) };
    const text = captureIo();

    expect(
      await statusCommand(
        { lease: '42', json: false },
        text.io,
        { createClient: () => provider },
      ),
    ).toBe(0);
    expect(text.out.join('\n')).toContain('escrow     : 10000');
    expect(text.out.join('\n')).toContain('price/call : 1000');

    const json = captureIo();
    await statusCommand(
      { lease: '42', json: true },
      json.io,
      { createClient: () => provider },
    );
    expect(JSON.parse(json.out.join('\n'))).toMatchObject({
      pricePaid: 10_000,
      pricePerCall: 1_000,
    });
  });

  it('passes token and on-chain checks for a valid lease', async () => {
    const bearer = token();
    const { io, out } = captureIo();
    const provider: LeaseStateProvider = {
      getLeaseState: vi.fn(async () => makeLease()),
    };

    expect(
      await statusCommand(args(bearer, true), io, {
        leaseStateProvider: provider,
        now: () => NOW * 1000,
      }),
    ).toBe(0);

    const result = JSON.parse(out.join('\n')) as {
      token: { lease_id: string };
      checks: Record<string, { passed: boolean }>;
      lease: LeaseState;
    };
    expect(result.token.lease_id).toBe('42');
    expect(result.lease.service).toBe('weather-api');
    expect(Object.values(result.checks).every((check) => check.passed)).toBe(true);
    expect(provider.getLeaseState).toHaveBeenCalledWith('42');
    expect(out.join('\n')).not.toContain(bearer);
  });

  it('fails the lease-active check for a revoked lease', async () => {
    const { io, out } = captureIo();
    const provider: LeaseStateProvider = {
      getLeaseState: async () => makeLease({ active: false, settled: true }),
    };

    expect(
      await statusCommand(args(token()), io, {
        leaseStateProvider: provider,
        now: () => NOW * 1000,
      }),
    ).toBe(1);
    expect(out.join('\n')).toContain('lease active   : FAIL');
    expect(out.join('\n')).toContain('consumer match : PASS');
    expect(out.join('\n')).toContain('quota          : PASS');
  });

  it('keeps token checks visible and reports chain checks failed on RPC errors', async () => {
    const bearer = token();
    const { io, out } = captureIo();
    const provider: LeaseStateProvider = {
      getLeaseState: async () => {
        throw new Error('RPC unavailable');
      },
    };

    expect(
      await statusCommand(args(bearer), io, {
        leaseStateProvider: provider,
        now: () => NOW * 1000,
      }),
    ).toBe(1);
    expect(out.join('\n')).toContain('signature      : PASS');
    expect(out.join('\n')).toContain('expiry         : PASS');
    expect(out.join('\n')).toContain('lease active   : FAIL (chain lookup failed: RPC unavailable)');
    expect(out.join('\n')).not.toContain(bearer);
  });

  it('never echoes a deliberately malformed token in stderr', async () => {
    const malformed = 'kls1.invalid.token.with.too.many.parts';
    const { io, err } = captureIo();

    expect(
      await statusCommand(args(malformed), io, {
        now: () => NOW * 1000,
      }),
    ).toBe(1);

    const stderr = err.join('\n');
    expect(stderr).not.toContain('invalid');
    expect(stderr).not.toContain('kls1.invalid');
    expect(stderr).toContain('kls1.<redacted>');
  });

  it('redacts tokens in verification error messages', async () => {
    const malformed = 'kls1.notbase64url!!!.sig';
    const { io, err } = captureIo();

    await statusCommand(args(malformed, false), io, {
      now: () => NOW * 1000,
    });

    const stderr = err.join('\n');
    expect(stderr).not.toContain('kls1.notbase64url');
    expect(stderr).toContain('kls1.<redacted>');
  });
});

describe('statusCommand --lease', () => {
  it('includes network and truncated contract id in human output', async () => {
    const { io, out } = captureIo();
    const provider: LeaseStateProvider = {
      getLeaseState: vi.fn(async () => makeLease()),
    };

    await statusCommand(
      { lease: '42', json: false },
      io,
      {
        leaseStateProvider: provider,
        networkName: 'testnet',
        contractId: 'CC2YHTV3ZOFZJGQ5ACJAZRY46JDAF4ZUWOBMFZTSMQAFIW4UOXDA3KRC',
      },
    );

    const output = out.join('\n');
    expect(output).toContain('network    : testnet');
    expect(output).toContain('contract   : CC2YHTV3...OXDA3KRC');
  });

  it('includes network and truncated contract id in JSON output', async () => {
    const { io, out } = captureIo();
    const provider: LeaseStateProvider = {
      getLeaseState: vi.fn(async () => makeLease()),
    };

    await statusCommand(
      { lease: '42', json: true },
      io,
      {
        leaseStateProvider: provider,
        networkName: 'mainnet',
        contractId: 'CC2YHTV3ZOFZJGQ5ACJAZRY46JDAF4ZUWOBMFZTSMQAFIW4UOXDA3KRC',
      },
    );

    const result = JSON.parse(out.join('\n')) as Record<string, unknown>;
    expect(result.network).toBe('mainnet');
    expect(result.contract_id).toBe('CC2YHTV3...OXDA3KRC');
  });

  it('resolves network from args when not provided in deps', async () => {
    const { io, out } = captureIo();
    const provider: LeaseStateProvider = {
      getLeaseState: vi.fn(async () => makeLease()),
    };

    await statusCommand(
      { lease: '42', network: 'local', json: false },
      io,
      {
        leaseStateProvider: provider,
      },
    );

    expect(out.join('\n')).toContain('network    : local');
  });

  it('defaults to testnet when network is not specified', async () => {
    const { io, out } = captureIo();
    const provider: LeaseStateProvider = {
      getLeaseState: vi.fn(async () => makeLease()),
    };

    await statusCommand(
      { lease: '42', json: false },
      io,
      {
        leaseStateProvider: provider,
      },
    );

    expect(out.join('\n')).toContain('network    : testnet');
  });

  it('defaults the network and omits an absent contract even with undefined dependencies', async () => {
    const { io, out } = captureIo();
    const provider: LeaseStateProvider = {
      getLeaseState: vi.fn(async () => makeLease()),
    };

    await statusCommand(
      { lease: '42', json: false },
      io,
      {
        leaseStateProvider: provider,
        networkName: undefined,
        contractId: undefined,
      },
    );

    const output = out.join('\n');
    expect(output).toContain('Lease 42');
    expect(output).toContain('network    : testnet');
    expect(output).not.toContain('contract');
  });
});

describe('statusCommand --lease', () => {
  it('prints remaining calls for an active lease', async () => {
    const { io, out } = captureIo();
    const provider: LeaseStateProvider = {
      getLeaseState: vi.fn(async () => makeLease({ callsUsed: 4, callsLimit: 10 })),
    };

    expect(
      await statusCommand({ lease: '42', checkChain: true, json: false }, io, {
        leaseStateProvider: provider,
        now: () => NOW * 1000,
      }),
    ).toBe(0);

    expect(out.join('\n')).toContain('remaining  : 6');
  });

  it('includes remainingCalls in JSON output', async () => {
    const { io, out } = captureIo();
    const provider: LeaseStateProvider = {
      getLeaseState: vi.fn(async () => makeLease({ callsUsed: 2, callsLimit: 10 })),
    };

    expect(
      await statusCommand({ lease: '42', checkChain: true, json: true }, io, {
        leaseStateProvider: provider,
        now: () => NOW * 1000,
      }),
    ).toBe(0);

    const result = JSON.parse(out.join('\n')) as LeaseState & { remainingCalls: number };
    expect(result.remainingCalls).toBe(8);
  });

  it('returns zero remaining for a settled lease', async () => {
    const { io, out } = captureIo();
    const provider: LeaseStateProvider = {
      getLeaseState: vi.fn(async () => makeLease({ callsUsed: 1, callsLimit: 500, settled: true })),
    };

    expect(
      await statusCommand({ lease: '42', checkChain: true, json: false }, io, {
        leaseStateProvider: provider,
        now: () => NOW * 1000,
      }),
    ).toBe(0);

    expect(out.join('\n')).toContain('remaining  : 0');
  });

  it('returns zero remaining for an inactive lease', async () => {
    const { io, out } = captureIo();
    const provider: LeaseStateProvider = {
      getLeaseState: vi.fn(async () => makeLease({ callsUsed: 1, callsLimit: 500, active: false })),
    };

    expect(
      await statusCommand({ lease: '42', checkChain: true, json: false }, io, {
        leaseStateProvider: provider,
        now: () => NOW * 1000,
      }),
    ).toBe(0);

    expect(out.join('\n')).toContain('remaining  : 0');
  });

  it('returns zero remaining for an expired lease', async () => {
    const { io, out } = captureIo();
    const provider: LeaseStateProvider = {
      getLeaseState: vi.fn(async () => makeLease({ callsUsed: 1, callsLimit: 500, expiresAt: NOW - 10 })),
    };

    expect(
      await statusCommand({ lease: '42', checkChain: true, json: false }, io, {
        leaseStateProvider: provider,
        now: () => NOW * 1000,
      }),
    ).toBe(0);

    expect(out.join('\n')).toContain('remaining  : 0');
  });

  it('returns zero remaining when all calls are used', async () => {
    const { io, out } = captureIo();
    const provider: LeaseStateProvider = {
      getLeaseState: vi.fn(async () => makeLease({ callsUsed: 10, callsLimit: 10 })),
    };

    expect(
      await statusCommand({ lease: '42', checkChain: true, json: false }, io, {
        leaseStateProvider: provider,
        now: () => NOW * 1000,
      }),
    ).toBe(0);

    expect(out.join('\n')).toContain('remaining  : 0');
  });
});

describe('status --all', () => {
  const ALL_ARGS: StatusArgs = { all: true, json: true };

  function session(leaseId: string, overrides: Partial<LeaseSession> = {}): LeaseSession {
    return {
      service: 'weather-api',
      leaseId,
      consumer: consumer.publicKey(),
      token: `kls1.${leaseId}.sig`,
      callsLimit: 10,
      issuedAt: NOW - 100,
      expiresAt: NOW + 600,
      txHash: null,
      network: 'testnet',
      ...overrides,
    } as LeaseSession;
  }

  function store(sessions: Record<string, LeaseSession[]>): SessionStore {
    return { load: async () => sessions, save: async () => {}, saveAll: async () => {} };
  }

  it('summarises mixed lease states without failing the command', async () => {
    const states: Record<string, LeaseState | Error> = {
      '1': makeLease({ leaseId: '1', callsUsed: 3, callsLimit: 10 }),
      '2': makeLease({ leaseId: '2', callsUsed: 5, callsLimit: 5 }),
      '3': makeLease({ leaseId: '3', active: false, settled: true }),
      '4': makeLease({ leaseId: '4', expiresAt: NOW - 1 }),
      '5': new LeaseNotFoundError('5'),
      '6': new Error('RPC unreachable for kls1.abc.def'),
    };
    const provider: LeaseStateProvider = {
      getLeaseState: async (id) => {
        const state = states[id];
        if (state instanceof Error) throw state;
        return state as LeaseState;
      },
    };
    const { io, out, err } = captureIo();

    const code = await statusCommand(ALL_ARGS, io, {
      now: () => NOW * 1000,
      leaseStateProvider: provider,
      store: store({
        'weather-api': ['1', '2', '3', '4', '5', '6'].map((id) => session(id)),
      }),
    });

    expect(code).toBe(0);
    expect(err).toEqual([]);
    const summary = JSON.parse(out.join('\n')) as StatusAllSummary;
    expect(summary.skipped_expired).toBe(0);
    expect(summary.leases.map((row) => [row.lease_id, row.status, row.reason])).toEqual([
      ['1', 'active', undefined],
      ['2', 'exhausted', undefined],
      ['3', 'unavailable', 'closed'],
      ['4', 'unavailable', 'expired'],
      ['5', 'unavailable', 'not_found'],
      ['6', 'unavailable', 'error'],
    ]);
    expect(summary.leases[0]).toMatchObject({ calls_used: 3, calls_limit: 10, calls_remaining: 7 });
    expect(summary.leases[4]).toMatchObject({ calls_used: null, calls_remaining: null });
    expect(summary.leases[5]?.error).toBe('RPC unreachable for kls1.<redacted>');
  });

  it('deduplicates lease ids and skips locally expired sessions', async () => {
    const looked: string[] = [];
    const { io, out } = captureIo();

    await statusCommand(ALL_ARGS, io, {
      now: () => NOW * 1000,
      leaseStateProvider: {
        getLeaseState: async (id) => {
          looked.push(id);
          return makeLease({ leaseId: id });
        },
      },
      store: store({
        'weather-api': [session('1'), session('1', { expiresAt: NOW + 900 }), session('old', { expiresAt: NOW - 5 })],
        'maps-api': [session('1', { service: 'maps-api' }), session('2', { service: 'maps-api' })],
      }),
    });

    expect(looked.sort()).toEqual(['1', '2']);
    const summary = JSON.parse(out.join('\n')) as StatusAllSummary;
    expect(summary.leases.map((row) => row.lease_id)).toEqual(['2', '1']);
    expect(summary.skipped_expired).toBe(1);
  });

  it('limits the number of concurrent lookups', async () => {
    let inFlight = 0;
    let peak = 0;
    const sessions = Array.from({ length: 10 }, (_, index) => session(String(index + 1)));
    const { io } = captureIo();

    await statusCommand(ALL_ARGS, io, {
      now: () => NOW * 1000,
      concurrency: 3,
      leaseStateProvider: {
        getLeaseState: async (id) => {
          inFlight += 1;
          peak = Math.max(peak, inFlight);
          await new Promise((resolve) => setTimeout(resolve, 5));
          inFlight -= 1;
          return makeLease({ leaseId: id });
        },
      },
      store: store({ 'weather-api': sessions }),
    });

    expect(peak).toBe(3);
  });

  it('prints a table with usage against limits', async () => {
    const { io, out } = captureIo();

    await statusCommand({ all: true, json: false }, io, {
      now: () => NOW * 1000,
      leaseStateProvider: {
        getLeaseState: async (id) =>
          id === '1'
            ? makeLease({ leaseId: '1', callsUsed: 4, callsLimit: 10 })
            : makeLease({ leaseId: id, active: false, settled: true }),
      },
      store: store({ 'weather-api': [session('1'), session('2')] }),
    });

    expect(out[0]).toMatch(/^SERVICE\s+LEASE ID\s+USED\/LIMIT\s+REMAINING\s+EXPIRES AT\s+STATUS$/);
    expect(out[1]).toMatch(/^weather-api\s+1\s+4\/10\s+6\s+\S+\s+active$/);
    expect(out[2]).toMatch(/unavailable \(settled or revoked\)$/);
  });

  it('treats a missing session store as no sessions', async () => {
    const { io, out } = captureIo();
    const provider = { getLeaseState: vi.fn() };

    const code = await statusCommand({ all: true, json: false }, io, {
      now: () => NOW * 1000,
      leaseStateProvider: provider,
      store: {
        load: async () => {
          throw new SessionStoreError('missing', '.keylease/sessions.json');
        },
        save: async () => {},
        saveAll: async () => {},
      },
    });

    expect(code).toBe(0);
    expect(out).toEqual(['(no unexpired stored sessions)']);
    expect(provider.getLeaseState).not.toHaveBeenCalled();
  });

  it('still fails on a corrupt session store', async () => {
    const { io } = captureIo();
    await expect(
      statusCommand(ALL_ARGS, io, {
        store: {
          load: async () => {
            throw new SessionStoreError('corrupt', '.keylease/sessions.json');
          },
          save: async () => {},
          saveAll: async () => {},
        },
      }),
    ).rejects.toBeInstanceOf(SessionStoreError);
  });
});

describe('selectSessionsForSummary', () => {
  it('keeps the latest-expiring copy of a duplicated lease id', () => {
    const base = {
      service: 's',
      consumer: 'c',
      token: 't',
      callsLimit: 1,
      issuedAt: 0,
      txHash: null,
      network: 'testnet',
    };
    const { selected, skippedExpired } = selectSessionsForSummary(
      {
        a: [{ ...base, leaseId: '1', expiresAt: NOW + 10 } as LeaseSession],
        b: [{ ...base, leaseId: '1', expiresAt: NOW + 20 } as LeaseSession],
      },
      NOW,
    );
    expect(selected).toHaveLength(1);
    expect(selected[0]?.expiresAt).toBe(NOW + 20);
    expect(skippedExpired).toBe(0);
  });
});

describe('mapWithConcurrency', () => {
  it('preserves input order', async () => {
    const result = await mapWithConcurrency([30, 10, 20], 2, async (ms) => {
      await new Promise((resolve) => setTimeout(resolve, ms));
      return ms;
    });
    expect(result).toEqual([30, 10, 20]);
  });

  it('handles an empty list', async () => {
    expect(await mapWithConcurrency([], 4, async (x: number) => x)).toEqual([]);
  });
});
