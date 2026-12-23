import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

import {
  AUDIT_BODY_PATH,
  AUDIT_ISSUE_TITLE,
  filterAuditAdvisories,
  renderAuditIssueBody,
  runAuditReport,
} from './audit-report.mjs';

const scriptPath = join(dirname(fileURLToPath(import.meta.url)), 'audit-report.mjs');

function advisory(overrides = {}) {
  return {
    severity: 'high',
    module_name: 'left-pad',
    patched_versions: '>=1.3.0',
    ...overrides,
  };
}

function fakeGh(responses) {
  const calls = [];
  const spawn = vi.fn((command, args) => {
    calls.push({ command, args });
    const response = responses.shift();
    if (response === undefined) throw new Error(`unexpected gh call: ${args.join(' ')}`);
    return { status: 0, stdout: '', stderr: '', ...response };
  });
  return { calls, spawn };
}

function harness(report, overrides = {}) {
  const gh = fakeGh(overrides.ghResponses ?? []);
  const log = vi.fn();
  const error = vi.fn();
  const writeFile = vi.fn(async () => undefined);
  const readFile = vi.fn(async () => JSON.stringify(report));
  const run = (args = {}) =>
    runAuditReport({
      reportPath: '/tmp/pnpm-audit.json',
      exitStatus: '1',
      readFile,
      writeFile,
      spawn: gh.spawn,
      log,
      error,
      ...args,
    });
  return { ...gh, log, error, writeFile, readFile, run };
}

describe('filterAuditAdvisories', () => {
  it('keeps only high and critical advisories and sorts them by id', () => {
    const rows = filterAuditAdvisories({
      advisories: {
        20: advisory({ severity: 'CRITICAL', module_name: 'critical-pkg' }),
        10: advisory({ severity: 'High', module_name: 'high-pkg' }),
        11: advisory({ severity: 'moderate' }),
        12: advisory({ severity: 'low' }),
        13: advisory({ severity: 'info' }),
        14: {},
      },
    });

    expect(rows).toEqual([
      { id: '10', severity: 'high', pkg: 'high-pkg', fixed: '>=1.3.0' },
      { id: '20', severity: 'critical', pkg: 'critical-pkg', fixed: '>=1.3.0' },
    ]);
  });

  it('accepts the alternate audit report shapes', () => {
    const rows = filterAuditAdvisories({
      advisories: {
        a: { severity: 'high', name: 'named-pkg' },
        b: {
          severity: 'critical',
          findings: [{ paths: ['@scope/pkg@1.2.3'] }],
          fixAvailable: { version: '1.4.0' },
        },
        c: { severity: 'high', recommendation: 'Upgrade to 2.x' },
      },
    });

    expect(rows).toEqual([
      { id: 'a', severity: 'high', pkg: 'named-pkg', fixed: 'not specified' },
      { id: 'b', severity: 'critical', pkg: '@scope/pkg', fixed: '1.4.0' },
      { id: 'c', severity: 'high', pkg: 'unknown', fixed: 'Upgrade to 2.x' },
    ]);
  });

  it('handles a report without advisories', () => {
    expect(filterAuditAdvisories({})).toEqual([]);
    expect(filterAuditAdvisories(undefined)).toEqual([]);
  });
});

describe('renderAuditIssueBody', () => {
  it('renders the markdown table and escapes pipes in fixed versions', () => {
    const body = renderAuditIssueBody([
      { id: '1', severity: 'high', pkg: 'pkg-a', fixed: '>=1.0.0 || <2.0.0' },
      { id: '2', severity: 'critical', pkg: 'pkg-b', fixed: 'a|b' },
    ]);

    expect(body.endsWith('\n')).toBe(true);
    expect(body).toContain('# pnpm dependency advisory tracking');
    expect(body).toContain('| Advisory | Severity | Package | Fixed version |');
    expect(body).toContain('| 1 | high | pkg-a | >=1.0.0 \\|\\| <2.0.0 |');
    expect(body).toContain('| 2 | critical | pkg-b | a\\|b |');
  });
});

describe('runAuditReport', () => {
  it('fails with usage text when the report path is missing', async () => {
    const error = vi.fn();
    const code = await runAuditReport({ error });

    expect(code).toBe(1);
    expect(error).toHaveBeenCalledWith(
      'usage: node scripts/audit-report.mjs <pnpm-audit.json> <exit-status>',
    );
  });

  it.each(['2', 'not-a-number', 'Infinity'])(
    'fails when the audit command exit status is invalid (%s)',
    async (exitStatus) => {
      const error = vi.fn();
      const code = await runAuditReport({
        reportPath: '/tmp/report.json',
        exitStatus,
        readFile: vi.fn(),
        error,
      });

      expect(code).toBe(1);
      expect(error).toHaveBeenCalledWith(`pnpm audit command failed (exit ${exitStatus})`);
    },
  );

  it('reports an operational failure when audit failed and left no usable JSON', async () => {
    const error = vi.fn();
    const code = await runAuditReport({
      reportPath: '/tmp/report.json',
      exitStatus: '1',
      readFile: async () => '{not json',
      error,
    });

    expect(code).toBe(1);
    expect(error).toHaveBeenCalledWith(
      'pnpm audit command failed (exit 1); no usable JSON report',
    );
  });

  it('rethrows malformed JSON when the audit command succeeded', async () => {
    const failing = harness({}, { ghResponses: [] });

    await expect(
      runAuditReport({
        reportPath: '/tmp/report.json',
        exitStatus: '0',
        readFile: async () => '{not json',
        writeFile: failing.writeFile,
        spawn: failing.spawn,
      }),
    ).rejects.toThrow(SyntaxError);
    expect(failing.writeFile).not.toHaveBeenCalled();
    expect(failing.spawn).not.toHaveBeenCalled();
  });

  it('exits 0 without touching GitHub when there are no high or critical advisories', async () => {
    const { run, writeFile, spawn, log, error } = harness({
      advisories: { 1: advisory({ severity: 'moderate' }) },
    });

    const code = await run();

    expect(code).toBe(0);
    expect(log).toHaveBeenCalledWith('No high or critical workspace advisories found.');
    expect(error).not.toHaveBeenCalled();
    expect(writeFile).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });

  it('creates a tracking issue when none is open', async () => {
    const { run, writeFile, calls, log, error } = harness(
      { advisories: { 7: advisory() } },
      {
        ghResponses: [
          { stdout: '[]' },
          { stdout: `https://github.com/KeyLease-Security/keylease-gateway/issues/99\n` },
        ],
      },
    );

    const code = await run();

    expect(code).toBe(0);
    expect(writeFile).toHaveBeenCalledWith(
      AUDIT_BODY_PATH,
      renderAuditIssueBody([{ id: '7', severity: 'high', pkg: 'left-pad', fixed: '>=1.3.0' }]),
    );
    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual({
      command: 'gh',
      args: [
        'issue',
        'list',
        '--state',
        'open',
        '--search',
        `${AUDIT_ISSUE_TITLE} in:title`,
        '--json',
        'number,title',
        '--limit',
        '20',
      ],
    });
    expect(calls[1]).toEqual({
      command: 'gh',
      args: [
        'issue',
        'create',
        '--title',
        AUDIT_ISSUE_TITLE,
        '--body-file',
        AUDIT_BODY_PATH,
      ],
    });
    expect(log).toHaveBeenCalledWith(
      'https://github.com/KeyLease-Security/keylease-gateway/issues/99',
    );
    expect(error).not.toHaveBeenCalled();
  });

  it('updates the existing tracking issue instead of creating another', async () => {
    const { run, calls, log } = harness(
      { advisories: { 7: advisory() } },
      {
        ghResponses: [
          {
            stdout: JSON.stringify([
              { number: 5, title: 'unrelated issue' },
              { number: 42, title: AUDIT_ISSUE_TITLE },
            ]),
          },
          {},
        ],
      },
    );

    const code = await run();

    expect(code).toBe(0);
    expect(calls[1]).toEqual({
      command: 'gh',
      args: ['issue', 'edit', '42', '--body-file', AUDIT_BODY_PATH],
    });
    expect(log).toHaveBeenCalledWith('Updated tracking issue #42');
  });

  it('returns 1 when the issue search fails', async () => {
    const { run, calls, error } = harness(
      { advisories: { 7: advisory() } },
      { ghResponses: [{ status: 1, stderr: 'gh: not logged in' }] },
    );

    const code = await run();

    expect(code).toBe(1);
    expect(error).toHaveBeenCalledWith('gh: not logged in');
    expect(calls).toHaveLength(1);
  });

  it('falls back to a generic message when search fails without stderr', async () => {
    const { run, error } = harness(
      { advisories: { 7: advisory() } },
      { ghResponses: [{ status: 1 }] },
    );

    const code = await run();

    expect(code).toBe(1);
    expect(error).toHaveBeenCalledWith('unable to search GitHub issues');
  });

  it('returns 1 when creating or updating the issue fails', async () => {
    const createHarness = harness(
      { advisories: { 7: advisory() } },
      { ghResponses: [{ stdout: '[]' }, { status: 1, stderr: 'create denied' }] },
    );
    expect(await createHarness.run()).toBe(1);
    expect(createHarness.error).toHaveBeenCalledWith('create denied');

    const updateHarness = harness(
      { advisories: { 7: advisory() } },
      {
        ghResponses: [
          { stdout: JSON.stringify([{ number: 42, title: AUDIT_ISSUE_TITLE }]) },
          { status: 1 },
        ],
      },
    );
    expect(await updateHarness.run()).toBe(1);
    expect(updateHarness.error).toHaveBeenCalledWith('unable to update issue #42');
  });

  it('returns 1 when creating fails without stderr', async () => {
    const { run, error } = harness(
      { advisories: { 7: advisory() } },
      { ghResponses: [{ stdout: '[]' }, { status: 1 }] },
    );

    expect(await run()).toBe(1);
    expect(error).toHaveBeenCalledWith('unable to create tracking issue');
  });

  it('supports a custom body path', async () => {
    const { run, writeFile, calls } = harness(
      { advisories: { 7: advisory() } },
      { ghResponses: [{ stdout: '[]' }, { stdout: 'created' }] },
    );

    await run({ bodyPath: '/tmp/custom-body.md' });

    expect(writeFile).toHaveBeenCalledWith('/tmp/custom-body.md', expect.any(String));
    expect(calls[1].args).toContain('/tmp/custom-body.md');
  });
});

describe('audit-report CLI entry point', () => {
  it('exits 1 with usage text when no report path is supplied', () => {
    const result = spawnSync(process.execPath, [scriptPath], { encoding: 'utf8' });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('usage: node scripts/audit-report.mjs');
  });

  it('exits 1 when the audit exit status is invalid', () => {
    const result = spawnSync(process.execPath, [scriptPath, '/tmp/report.json', '2'], {
      encoding: 'utf8',
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('pnpm audit command failed (exit 2)');
  });
});
