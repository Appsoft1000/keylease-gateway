import { bench, describe } from 'vitest';
import { buildUpstreamHeaders, resolveUpstreamUrl } from '../server.js';

const typicalHeaders: Record<string, string> = {
  accept: 'application/json',
  'content-type': 'application/json',
  'user-agent': 'keylease-bench/1',
  'x-request-id': 'bench-request-123',
  'x-trace-id': 'bench-trace-456',
  'if-none-match': '"bench-etag"',
  'x-keylease-secret': 'must-be-filtered',
  cookie: 'session=bench; theme=dark',
};

const largeHeaders: Record<string, string> = Object.fromEntries([
  ...Object.entries(typicalHeaders),
  ...Array.from({ length: 128 }, (_, index) => [
    `x-client-metadata-${index}`,
    `metadata-value-${index}`,
  ]),
]);

const upstream = 'https://api.example.com/v1';
const typicalUrl = '/weather?city=lagos&units=metric&current=true';
const longQueryUrl = `/search?${Array.from(
  { length: 128 },
  (_, index) => `filter_${index}=${'value'.repeat(8)}`,
).join('&')}`;

describe('Proxy request preparation hot paths', () => {
  bench('build upstream headers: typical', () => {
    buildUpstreamHeaders(typicalHeaders, {
      forwardHeaders: ['x-request-id', 'x-trace-id'],
    });
  });

  bench('build upstream headers: large (136 headers)', () => {
    buildUpstreamHeaders(largeHeaders, {
      forwardHeaders: ['x-request-id', 'x-trace-id'],
    });
  });

  bench('resolve upstream URL: typical query', () => {
    resolveUpstreamUrl(upstream, typicalUrl);
  });

  bench('resolve upstream URL: long query (128 parameters)', () => {
    resolveUpstreamUrl(upstream, longQueryUrl);
  });
});
