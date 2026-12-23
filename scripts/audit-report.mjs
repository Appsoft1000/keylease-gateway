import { readFile as readFileFromDisk, writeFile as writeFileToDisk } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const AUDIT_ISSUE_TITLE = 'security: pnpm audit high and critical advisories';
export const AUDIT_BODY_PATH = '/tmp/keylease-pnpm-audit-issue.md';
export const AUDIT_SEVERITIES = ['high', 'critical'];

/** Keeps high and critical advisories, normalises fields and sorts by id. */
export function filterAuditAdvisories(report) {
  const advisories = report?.advisories ?? {};
  return Object.entries(advisories)
    .map(([id, advisory]) => {
      const severity = String(advisory?.severity ?? 'unknown');
      if (!AUDIT_SEVERITIES.includes(severity.toLowerCase())) return null;
      const pkg =
        advisory?.module_name ??
        advisory?.name ??
        advisory?.findings?.[0]?.paths?.[0]?.split?.('@')?.slice(0, -1)?.join('@') ??
        'unknown';
      const fixed =
        advisory?.patched_versions ??
        advisory?.fixAvailable?.version ??
        advisory?.recommendation ??
        'not specified';
      return { id, severity: severity.toLowerCase(), pkg, fixed };
    })
    .filter(Boolean)
    .sort((a, b) => a.id.localeCompare(b.id));
}

/** Renders the tracking issue body for the filtered advisories. */
export function renderAuditIssueBody(rows) {
  const lines = [
    '# pnpm dependency advisory tracking',
    '',
    '> This issue is maintained automatically by the weekly workspace audit.',
    '',
    '| Advisory | Severity | Package | Fixed version |',
    '|---|---|---|---|',
    ...rows.map(
      (row) =>
        `| ${row.id} | ${row.severity} | ${row.pkg} | ${String(row.fixed).replaceAll('|', '\\|')} |`,
    ),
  ];
  return `${lines.join('\n')}\n`;
}

/**
 * Parses a `pnpm audit --json` report and creates or updates the tracking
 * issue through `gh`. Returns the process exit code instead of exiting so it
 * can be tested without touching GitHub or the filesystem.
 */
export async function runAuditReport({
  reportPath,
  exitStatus = '0',
  readFile = (path) => readFileFromDisk(path, 'utf8'),
  writeFile = (path, contents) => writeFileToDisk(path, contents),
  spawn = spawnSync,
  log = (message) => console.log(message),
  error = (message) => console.error(message),
  bodyPath = AUDIT_BODY_PATH,
} = {}) {
  if (!reportPath) {
    error('usage: node scripts/audit-report.mjs <pnpm-audit.json> <exit-status>');
    return 1;
  }

  const statusCode = Number(exitStatus);
  if (!Number.isFinite(statusCode) || statusCode > 1) {
    error(`pnpm audit command failed (exit ${exitStatus})`);
    return 1;
  }

  let report;
  try {
    report = JSON.parse(await readFile(reportPath));
  } catch (caught) {
    if (Number(exitStatus) !== 0) {
      error(`pnpm audit command failed (exit ${exitStatus}); no usable JSON report`);
      return 1;
    }
    throw caught;
  }

  const rows = filterAuditAdvisories(report);
  if (rows.length === 0) {
    log('No high or critical workspace advisories found.');
    return 0;
  }

  await writeFile(bodyPath, renderAuditIssueBody(rows));

  const title = AUDIT_ISSUE_TITLE;
  const search = spawn(
    'gh',
    [
      'issue',
      'list',
      '--state',
      'open',
      '--search',
      `${title} in:title`,
      '--json',
      'number,title',
      '--limit',
      '20',
    ],
    { encoding: 'utf8' },
  );
  if (search.status !== 0) {
    error(search.stderr || 'unable to search GitHub issues');
    return 1;
  }

  const issues = JSON.parse(search.stdout || '[]');
  const existing = issues.find((issue) => issue.title === title);
  if (existing) {
    const update = spawn(
      'gh',
      ['issue', 'edit', String(existing.number), '--body-file', bodyPath],
      { encoding: 'utf8' },
    );
    if (update.status !== 0) {
      error(update.stderr || `unable to update issue #${existing.number}`);
      return 1;
    }
    log(`Updated tracking issue #${existing.number}`);
  } else {
    const create = spawn(
      'gh',
      ['issue', 'create', '--title', title, '--body-file', bodyPath],
      { encoding: 'utf8' },
    );
    if (create.status !== 0) {
      error(create.stderr || 'unable to create tracking issue');
      return 1;
    }
    log(create.stdout.trim());
  }
  return 0;
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : '';
if (invokedPath !== '' && import.meta.url === invokedPath) {
  const [reportPath, exitStatus = '0'] = process.argv.slice(2);
  process.exit(await runAuditReport({ reportPath, exitStatus }));
}
