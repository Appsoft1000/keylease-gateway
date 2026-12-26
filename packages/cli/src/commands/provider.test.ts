import { Keypair } from '@stellar/stellar-sdk';
import { describe, expect, it, vi } from 'vitest';
import { CliError, run, type CliIo } from '../index.js';
import {
  describeSetServiceActiveError,
  registerServiceCommand,
  setServiceActiveCommand,
  type RegisterServiceArgs,
  type SetServiceActiveArgs,
} from './provider.js';
import {
  ContractCallError,
  SorobanClient,
  type RegisterServiceResult,
  type ServiceState,
} from '../client/soroban.js';

const PROVIDER = Keypair.random();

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

function state(active: boolean): ServiceState {
  return {
    service: 'weather-api',
    provider: PROVIDER.publicKey(),
    pricePerCall: 1_000,
    active,
    leaseCount: 2,
  };
}

function args(overrides: Partial<SetServiceActiveArgs> = {}): SetServiceActiveArgs {
  return {
    service: 'weather-api',
    active: true,
    secret: PROVIDER.secret(),
    json: false,
    ...overrides,
  };
}

describe('setServiceActiveCommand', () => {
  it('activates a service as its provider', async () => {
    const setServiceActive = vi.fn(async () => state(true));
    const { io, out, err } = captureIo();

    expect(
      await setServiceActiveCommand(args({ active: true }), io, {
        createClient: () => ({ setServiceActive }),
      }),
    ).toBe(0);
    expect(err).toEqual([]);
    const [signer, service, active] = setServiceActive.mock.calls[0] as unknown as [
      Keypair,
      string,
      boolean,
    ];
    expect(signer.publicKey()).toBe(PROVIDER.publicKey());
    expect(service).toBe('weather-api');
    expect(active).toBe(true);
    expect(out.join('\n')).toContain('Service "weather-api" is now active');
  });

  it('deactivates a service and prints JSON with --json', async () => {
    const { io, out } = captureIo();
    expect(
      await setServiceActiveCommand(args({ active: false, json: true }), io, {
        createClient: () => ({ setServiceActive: async () => state(false) }),
      }),
    ).toBe(0);
    expect(JSON.parse(out.join('\n'))).toEqual({
      service: 'weather-api',
      provider: PROVIDER.publicKey(),
      active: false,
      price_per_call: 1_000,
      lease_count: 2,
    });

    const human = captureIo();
    expect(
      await setServiceActiveCommand(args({ active: false }), human.io, {
        createClient: () => ({ setServiceActive: async () => state(false) }),
      }),
    ).toBe(0);
    expect(human.out.join('\n')).toContain('inactive (paused)');
  });

  it('returns a clear error when the signer is not the provider', async () => {
    const signer = Keypair.random();
    await expect(
      setServiceActiveCommand(args({ secret: signer.secret() }), captureIo().io, {
        createClient: () => ({
          setServiceActive: async () => {
            throw new ContractCallError(
              'set_service_active',
              14,
              'HostError: Error(Contract, #14)',
            );
          },
        }),
      }),
    ).rejects.toMatchObject({
      code: 'auth_failure',
      exitCode: 1,
      message: expect.stringContaining('not the provider'),
    });

    const { io, out, err } = captureIo();
    const code = await run(
      ['set-service-active', '--service', 'weather-api', '--active', 'true', '--secret', signer.secret(), '--json'],
      io,
      {
        'set-service-active': {
          createClient: () => ({
            setServiceActive: async () => {
              throw new ContractCallError('set_service_active', 14, 'Error(Contract, #14)');
            },
          }),
        },
      },
    );
    expect(code).toBe(1);
    expect(out).toEqual([]);
    expect(JSON.parse(err.join('\n')).error.code).toBe('auth_failure');
  });

  it('recognises auth failures reported only as text', async () => {
    await expect(
      setServiceActiveCommand(args(), captureIo().io, {
        createClient: () => ({
          setServiceActive: async () => {
            throw new Error('HostError: require_auth failed for provider');
          },
        }),
      }),
    ).rejects.toMatchObject({ code: 'auth_failure', exitCode: 1 });
    expect(describeSetServiceActiveError(new Error('other'), 'weather-api')).toBeNull();
  });

  it('reports an unregistered service clearly', async () => {
    await expect(
      setServiceActiveCommand(args(), captureIo().io, {
        createClient: () => ({
          setServiceActive: async () => {
            throw new ContractCallError('set_service_active', 3, 'Error(Contract, #3)');
          },
        }),
      }),
    ).rejects.toMatchObject({
      code: 'service_not_found',
      exitCode: 1,
      message: expect.stringContaining('not registered'),
    });
  });

  it('accepts only strict boolean values for --active', async () => {
    const { parseArgv } = await import('../index.js');
    expect(
      parseArgv([
        'set-service-active',
        '--service',
        'weather-api',
        '--active',
        'false',
        '--secret',
        PROVIDER.secret(),
        '--json',
      ]),
    ).toMatchObject({ command: 'set-service-active', args: { active: false, json: true } });
    for (const invalid of ['yes', '1', 'TRUE', '']) {
      expect(() =>
        parseArgv([
          'set-service-active',
          '--service',
          'weather-api',
          '--active',
          invalid,
          '--secret',
          PROVIDER.secret(),
        ]),
      ).toThrow(CliError);
    }
    expect(() =>
      parseArgv(['set-service-active', '--service', 'weather-api', '--secret', PROVIDER.secret()]),
    ).toThrow(/--active is required/);
    expect(() =>
      parseArgv(['set-service-active', '--service', 'weather-api', '--active', 'true']),
    ).toThrow(/--secret is required/);
  });
});

function registerArgs(overrides: Partial<RegisterServiceArgs> = {}): RegisterServiceArgs {
  return {
    service: 'weather-api',
    price: 1_000,
    secret: PROVIDER.secret(),
    json: false,
    ...overrides,
  };
}

function registered(): RegisterServiceResult {
  return { txHash: 'deadbeef', service: state(true) };
}

describe('registerServiceCommand', () => {
  it('registers a service and reports the transaction hash', async () => {
    const registerServiceWithTxHash = vi.fn(async () => registered());
    const { io, out, err } = captureIo();

    expect(
      await registerServiceCommand(registerArgs(), io, {
        createClient: () => ({ registerServiceWithTxHash }),
      }),
    ).toBe(0);
    expect(err).toEqual([]);
    const [signer, service, price] = registerServiceWithTxHash.mock.calls[0] as unknown as [
      Keypair,
      string,
      number,
    ];
    expect(signer.publicKey()).toBe(PROVIDER.publicKey());
    expect(service).toBe('weather-api');
    expect(price).toBe(1_000);
    expect(out.join('\n')).toContain('Registered service "weather-api"');
    expect(out.join('\n')).toContain('deadbeef');
  });

  it('prints the transaction hash and service state with --json', async () => {
    const { io, out } = captureIo();
    expect(
      await registerServiceCommand(registerArgs({ json: true }), io, {
        createClient: () => ({ registerServiceWithTxHash: async () => registered() }),
      }),
    ).toBe(0);
    expect(JSON.parse(out.join('\n'))).toEqual({
      tx_hash: 'deadbeef',
      service: {
        service: 'weather-api',
        provider: PROVIDER.publicKey(),
        active: true,
        price_per_call: 1_000,
        lease_count: 2,
      },
    });
  });

  it('rejects invalid prices', async () => {
    const { parseArgv } = await import('../index.js');
    for (const price of ['-1', 'abc', '1.5', '']) {
      expect(() =>
        parseArgv([
          'register-service',
          '--service',
          'weather-api',
          '--price',
          price,
          '--secret',
          PROVIDER.secret(),
        ]),
      ).toThrow(CliError);
    }
    expect(() =>
      parseArgv(['register-service', '--service', 'weather-api', '--secret', PROVIDER.secret()]),
    ).toThrow(/--price is required/);

    await expect(
      registerServiceCommand(registerArgs({ price: 0 }), captureIo().io, {
        createClient: () => ({
          registerServiceWithTxHash: async () => registered(),
        }),
      }),
    ).rejects.toMatchObject({ code: 'invalid_price', exitCode: 2 });

    await expect(
      registerServiceCommand(registerArgs(), captureIo().io, {
        createClient: () => ({
          registerServiceWithTxHash: async () => {
            throw new ContractCallError('register_service', 12, 'Error(Contract, #12)');
          },
        }),
      }),
    ).rejects.toMatchObject({ code: 'invalid_price' });
  });

  it('reports Unauthorized when another provider owns the service', async () => {
    const signer = Keypair.random();
    await expect(
      registerServiceCommand(registerArgs({ secret: signer.secret() }), captureIo().io, {
        createClient: () => ({
          registerServiceWithTxHash: async () => {
            throw new ContractCallError('register_service', 14, 'Error(Contract, #14)');
          },
        }),
      }),
    ).rejects.toMatchObject({
      code: 'auth_failure',
      exitCode: 1,
      message: expect.stringContaining('not the provider'),
    });

    const { io, err, out } = captureIo();
    const code = await run(
      [
        'register-service',
        '--service',
        'weather-api',
        '--price',
        '1000',
        '--secret',
        signer.secret(),
        '--json',
      ],
      io,
      {
        'register-service': {
          createClient: () => ({
            registerServiceWithTxHash: async () => {
              throw new ContractCallError('register_service', 14, 'Error(Contract, #14)');
            },
          }),
        },
      },
    );
    expect(code).toBe(1);
    expect(out).toEqual([]);
    expect(JSON.parse(err.join('\n')).error.code).toBe('auth_failure');
  });

  it('passes --poll-interval into SorobanClientOptions', async () => {
    const fromEnv = vi
      .spyOn(SorobanClient, 'fromEnv')
      .mockReturnValue({
        registerServiceWithTxHash: async () => registered(),
      } as unknown as SorobanClient);
    const { io } = captureIo();

    expect(
      await registerServiceCommand(registerArgs({ pollIntervalMs: 250 }), io, {
        logger: undefined,
      }),
    ).toBe(0);
    expect(fromEnv).toHaveBeenCalledWith(
      expect.objectContaining({ KEYLEASE_NETWORK: undefined }),
      undefined,
      expect.objectContaining({ txPollIntervalMs: 250 }),
    );

    await registerServiceCommand(registerArgs(), io);
    expect(fromEnv).toHaveBeenLastCalledWith(
      expect.anything(),
      undefined,
      expect.objectContaining({ txPollIntervalMs: undefined }),
    );
  });
});
