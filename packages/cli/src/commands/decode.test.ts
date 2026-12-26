import { Keypair } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import { CliError, parseArgv, renderHelp, run, type CliIo } from '../index.js';
import { mintSessionToken } from '../token.js';
import { decodeCommand } from './decode.js';

const consumer = Keypair.random();
const NOW = 1_700_000_000;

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

function mint(overrides: Partial<Parameters<typeof mintSessionToken>[0]> = {}): string {
  return mintSessionToken({
    leaseId: 'lease-abc',
    consumerSecret: consumer.secret(),
    issuedAt: NOW,
    expiresAt: NOW + 300,
    ...overrides,
  });
}

function signatureSegment(token: string): string {
  return token.split('.')[2] as string;
}

describe('decodeCommand', () => {
  it('prints the claims of a valid token labelled as unverified', async () => {
    const token = mint({ service: 'weather-api' });
    const { io, out, err } = captureIo();

    expect(await decodeCommand({ token, json: false }, io)).toBe(0);
    expect(err).toEqual([]);

    const output = out.join('\n');
    expect(out[0]).toContain('Unverified');
    expect(out[0]).toContain('NOT verified');
    expect(output).toContain('lease-abc');
    expect(output).toContain(consumer.publicKey());
    expect(output).toContain('weather-api');
    expect(output).toContain(new Date((NOW + 300) * 1000).toISOString());
  });

  it('omits the service line for legacy tokens without the claim', async () => {
    const { io, out } = captureIo();

    expect(await decodeCommand({ token: mint(), json: false }, io)).toBe(0);
    expect(out.join('\n')).not.toContain('service');
  });

  it('supports --json with an unverified envelope around the claims', async () => {
    const token = mint({ service: 'weather-api' });
    const { io, out, err } = captureIo();

    expect(await decodeCommand({ token, json: true }, io)).toBe(0);
    expect(err).toEqual([]);

    const parsed = JSON.parse(out.join('\n')) as {
      unverified: boolean;
      claims: Record<string, unknown>;
    };
    expect(parsed.unverified).toBe(true);
    expect(parsed.claims).toMatchObject({
      v: 1,
      lease_id: 'lease-abc',
      consumer: consumer.publicKey(),
      iat: NOW,
      exp: NOW + 300,
      service: 'weather-api',
    });
    expect('signature' in parsed).toBe(false);
    expect('token' in parsed).toBe(false);
  });

  it('never prints the signature segment or the raw token', async () => {
    const token = mint({ service: 'weather-api' });

    for (const json of [false, true]) {
      const { io, out, err } = captureIo();
      expect(await decodeCommand({ token, json }, io)).toBe(0);
      const combined = [...out, ...err].join('\n');
      expect(combined).not.toContain(token);
      expect(combined).not.toContain(signatureSegment(token));
    }
  });

  it('decodes without verifying the signature', async () => {
    const [prefix, payload] = mint().split('.') as [string, string, string];
    const forgedSignature = Buffer.alloc(64).toString('base64url');
    const { io, out } = captureIo();

    expect(await decodeCommand({ token: `${prefix}.${payload}.${forgedSignature}`, json: false }, io)).toBe(
      0,
    );
    expect(out.join('\n')).toContain('lease-abc');
  });

  it('decodes expired tokens, which are the ones being debugged', async () => {
    const token = mint({ issuedAt: NOW - 600, expiresAt: NOW - 300 });
    const { io, out } = captureIo();

    expect(await decodeCommand({ token, json: false }, io)).toBe(0);
    expect(out.join('\n')).toContain('lease-abc');
  });

  it.each([[''], ['nonsense'], ['kls1.only-one-segment'], ['kls1.@@@not-base64@@@.sig']])(
    'rejects malformed token %j with exit code 1',
    async (token) => {
      const { io, out, err } = captureIo();
      expect(await decodeCommand({ token, json: false }, io)).toBe(1);
      expect(out).toEqual([]);
      expect(err.join('\n')).toContain('error:');
    },
  );

  it.each([['jwt'], ['kls2'], ['kls0'], ['KLS1']])(
    'rejects wrong-prefix token %j without printing it back',
    async (prefix) => {
      const [, payload, signature] = mint().split('.') as [string, string, string];
      const token = `${prefix}.${payload}.${signature}`;
      const { io, out, err } = captureIo();

      expect(await decodeCommand({ token, json: false }, io)).toBe(1);
      expect(out).toEqual([]);
      const combined = err.join('\n');
      expect(combined).toContain('error:');
      expect(combined).not.toContain(token);
      expect(combined).not.toContain(signature);
    },
  );

  it('renders a machine-readable malformed_token error with --json', async () => {
    const { io, out, err } = captureIo();
    expect(await decodeCommand({ token: 'bogus', json: true }, io)).toBe(1);
    expect(out).toEqual([]);
    const response = JSON.parse(err.join('\n')) as { error: { code: string; message: string } };
    expect(response.error.code).toBe('malformed_token');
  });
});

describe('decode-token argument parsing', () => {
  const TOKEN = 'kls1.payload.signature';

  it('parses a positional token and --json', () => {
    expect(parseArgv(['decode-token', TOKEN])).toEqual({
      command: 'decode-token',
      args: { token: TOKEN, json: false },
    });
    expect(parseArgv(['decode-token', TOKEN, '--json'])).toEqual({
      command: 'decode-token',
      args: { token: TOKEN, json: true },
    });
  });

  it('requires exactly one token argument', () => {
    try {
      parseArgv(['decode-token']);
      expect.unreachable('expected a missing_option CliError');
    } catch (error) {
      expect(error).toBeInstanceOf(CliError);
      expect((error as CliError).code).toBe('missing_option');
    }
    expect(() => parseArgv(['decode-token', TOKEN, 'extra'])).toThrow(/unexpected argument/);
  });

  it('is dispatched by run() and documented in help', async () => {
    const token = mint();
    const { io, out, err } = captureIo();
    expect(await run(['decode-token', token], io, { cwd: '/' })).toBe(0);
    expect(err).toEqual([]);
    expect(out.join('\n')).toContain('lease-abc');

    const help = renderHelp();
    expect(help).toContain('decode-token <token>');
    expect(help).toContain('decode-token Decode a session token offline');
  });
});
