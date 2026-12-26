import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// Keeps the error-code table in docs/proxy-reference.md in step with the codes
// the proxy emits (verifier denials and server error bodies) and with the
// golden fixtures the proxy tests assert against.
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (path) => readFileSync(join(root, path), 'utf8');

const verifierSource = read('packages/proxy/src/verifier.ts');
const serverSource = read('packages/proxy/src/server.ts');
const verifierTests = read('packages/proxy/src/verifier.test.ts');
const doc = read('docs/proxy-reference.md');

function failureReasons() {
  const body = /const FAILURE_REASONS[^=]*=\s*\[([\s\S]*?)\];/.exec(verifierSource)?.[1];
  if (body === undefined) throw new Error('FAILURE_REASONS not found in verifier.ts');
  return [...body.matchAll(/'([a-z_]+)'/g)].map(([, code]) => code);
}

/** Status for each verifier denial, read from `this.deny(<status>, <reason>, ...)` calls. */
function verifierStatuses() {
  const statuses = new Map();
  const call = /this\.deny\(\s*(\d{3}),\s*((?:[^()]|\([^()]*\))*?),/g;
  for (const [, status, reasonExpression] of verifierSource.matchAll(call)) {
    for (const [, code] of reasonExpression.matchAll(/'([a-z_]+)'/g)) {
      const previous = statuses.get(code);
      if (previous !== undefined && previous !== Number(status)) {
        throw new Error(`verifier emits ${code} with both ${previous} and ${status}`);
      }
      statuses.set(code, Number(status));
    }
  }
  return statuses;
}

function objectKeys(source, name, valuePattern) {
  const body = new RegExp(`export const ${name}[^=]*=\\s*\\{([\\s\\S]*?)\\n\\};`).exec(source)?.[1];
  if (body === undefined) throw new Error(`${name} not found in server.ts`);
  const keys = [];
  for (const [, quoted, bare] of body.matchAll(
    new RegExp(`^\\s+(?:'([^']+)'|([A-Za-z_][A-Za-z0-9_]*)):\\s*${valuePattern}`, 'gm'),
  )) {
    keys.push(quoted ?? bare);
  }
  return keys;
}

function fixtureStatuses() {
  const statuses = new Map();
  for (const fixture of ['proxy-errors', 'client-errors']) {
    const entries = JSON.parse(read(`packages/proxy/test/golden/${fixture}.json`));
    for (const entry of entries) {
      const code = entry.body?.error;
      // Fastify's 500 shape is framework-generated and has no proxy error code.
      if (typeof code !== 'string' || entry.name === 'internal_server_error') continue;
      statuses.set(code, entry.status);
    }
  }
  return statuses;
}

function documentedRows() {
  const section = doc.split('## Error codes')[1]?.split('### Example error responses')[0];
  if (section === undefined) throw new Error('docs/proxy-reference.md has no Error codes section');
  const rows = new Map();
  for (const [, code, status, retryable, condition] of section.matchAll(
    /^\| `([^`]+)` \| (\d{3}) \| ([^|]+?) \| ([^|]+?) \|$/gm,
  )) {
    if (rows.has(code)) throw new Error(`duplicate documented error code: ${code}`);
    rows.set(code, { status: Number(status), retryable: retryable.trim(), condition: condition.trim() });
  }
  return rows;
}

const reasons = failureReasons();
const verifierMap = verifierStatuses();
const registry = new Set(objectKeys(serverSource, 'PROXY_PROBLEM_TYPES', 'problemTypeUri\\('));
const titles = new Set(objectKeys(serverSource, 'PROXY_PROBLEM_TITLES', "'"));
const fixtures = fixtureStatuses();
const rows = documentedRows();

describe('docs/proxy-reference.md error codes', () => {
  it('reads a non-empty implementation registry', () => {
    expect(reasons.length).toBeGreaterThan(10);
    expect(registry.size).toBeGreaterThan(20);
    expect(fixtures.size).toBeGreaterThan(5);
  });

  it('registers every verifier failure reason as a proxy problem type', () => {
    for (const reason of reasons) {
      expect(registry.has(reason), `missing PROXY_PROBLEM_TYPES entry for ${reason}`).toBe(true);
      expect(verifierMap.has(reason), `no this.deny status for ${reason}`).toBe(true);
    }
  });

  it('covers every fixture code and nothing else', () => {
    const implemented = new Set([...reasons, ...fixtures.keys()]);
    expect([...registry].sort()).toEqual([...implemented].sort());
  });

  it('keeps problem titles aligned with problem types', () => {
    expect([...titles].sort()).toEqual([...registry].sort());
  });

  it('documents every implemented code and no invented ones', () => {
    expect([...rows.keys()].sort()).toEqual([...registry].sort());
  });

  it('documents the status emitted by the implementation and tests', () => {
    for (const [code, row] of rows) {
      const expected = verifierMap.get(code) ?? fixtures.get(code);
      expect(expected, `no implementation status found for ${code}`).toBeDefined();
      expect(row.status, `status for ${code}`).toBe(expected);
    }
  });

  it('marks only retryable statuses as retryable', () => {
    const retryableStatuses = new Set([408, 429, 502, 503, 504]);
    for (const [code, row] of rows) {
      expect(row.retryable.length, `empty retryability for ${code}`).toBeGreaterThan(0);
      const startsWithYes = /^yes\b/i.test(row.retryable);
      expect(startsWithYes, `retryability for ${code} (${row.status})`).toBe(
        retryableStatuses.has(row.status),
      );
      expect(row.condition.length, `empty condition for ${code}`).toBeGreaterThan(0);
    }
  });

  it('shows a legacy and an RFC 9457 example body', () => {
    expect(doc).toContain('"error": "quota_exhausted"');
    expect(doc).toContain('"type": "https://keylease.dev/problems/quota_exhausted"');
  });

  it('documents Retry-After for every 429 and 503 code', () => {
    for (const [code, row] of rows) {
      if (row.status !== 429 && row.status !== 503) continue;
      expect(doc, `missing Retry-After guidance for ${code}`).toContain(`| \`${row.status} ${code}\``);
    }
  });

  it('is covered by the verifier tests', () => {
    for (const reason of reasons) {
      expect(verifierTests, `verifier.test.ts does not mention ${reason}`).toContain(`'${reason}'`);
    }
  });

  it('is linked from the README', () => {
    expect(read('README.md')).toContain('](./docs/proxy-reference.md#error-codes)');
  });
});
