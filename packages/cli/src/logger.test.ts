import { describe, expect, it } from 'vitest';
import { createDebugLogger, noopLogger, redactUrl } from './logger.js';

describe('createDebugLogger', () => {
  it('prefixes lines and redacts session tokens', () => {
    const lines: string[] = [];
    const logger = createDebugLogger((line) => lines.push(line));

    logger.debug('verifying kls1.eyJsZWFzZSI6IjcifQ.c2lnbmF0dXJl');

    expect(lines).toEqual(['debug: verifying kls1.<redacted>']);
  });
});

describe('noopLogger', () => {
  it('discards messages', () => {
    expect(() => noopLogger.debug('ignored')).not.toThrow();
  });
});

describe('redactUrl', () => {
  it('keeps only the origin', () => {
    expect(redactUrl('https://user:pass@rpc.example.com:8443/v1/key?token=abc')).toBe(
      'https://rpc.example.com:8443',
    );
    expect(redactUrl('http://localhost:8000/soroban/rpc')).toBe('http://localhost:8000');
  });

  it('never echoes an unparseable URL', () => {
    expect(redactUrl('not a url with secret')).toBe('<invalid url>');
  });
});
