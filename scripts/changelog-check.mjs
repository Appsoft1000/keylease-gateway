#!/usr/bin/env node
/**
 * CI changelog gate for pull requests.
 *
 * Ensures pull requests carrying user-facing labels add at least one entry
 * under `## [Unreleased]` in `CHANGELOG.md`, unless the PR carries
 * `skip-changelog`, is docs-only, or is a chore without behaviour changes.
 *
 * Inputs can be passed via CLI flags (`--base`, `--labels`, `--changed-files`,
 * `--title`, `--changelog`) or environment variables (`BASE_REF`, `PR_LABELS`,
 * `CHANGED_FILES`, `PR_TITLE`). Runs plain `git diff` locally with no API calls.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/**
 * Labels that represent user-facing changes requiring a `CHANGELOG.md` entry.
 *
 * Derived from CONTRIBUTING.md and `scripts/issues/*.mjs`:
 * - `enhancement`, `bug`, `security` -> user-facing
 * - `documentation`, `area/*`, `size/*`, `points/*`, `wave-*`,
 *   `Stellar Wave`, `good first issue`, `help wanted`, `dependencies`
 *   -> metadata, area, effort, or non-user-facing labels
 */
export const USER_FACING_LABELS = ['enhancement', 'bug', 'security'];
export const SKIP_CHANGELOG_LABEL = 'skip-changelog';
export const UNRELEASED_HEADING = '## [Unreleased]';

const DOC_ONLY_ROOT_FILES = new Set(['.lycheeignore', '_typos.toml', 'LICENSE']);
const CHORE_LABELS = new Set(['chore', 'dependencies']);
const CHORE_TITLE_PATTERN = /^chore(\([^)]*\))?(!)?:/i;
const HUNK_HEADER_PATTERN = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

function normalizePath(filePath) {
  return filePath.replace(/\\/g, '/').trim();
}

/** True for documentation or markdown-only repository files. */
export function isDocPath(filePath) {
  const normalized = normalizePath(filePath);
  if (normalized.length === 0) return false;
  return (
    /\.md$/i.test(normalized) ||
    normalized.startsWith('docs/') ||
    DOC_ONLY_ROOT_FILES.has(normalized)
  );
}

/**
 * True for files whose changes can affect runtime, CLI, proxy, or contract
 * behaviour (excluding test files).
 */
export function isBehaviourPath(filePath) {
  const normalized = normalizePath(filePath);
  if (normalized.length === 0) return false;
  if (/\.test\.[cm]?[jt]sx?$/i.test(normalized)) return false;
  return (
    /^packages\/[^/]+\/src\//.test(normalized) ||
    /^contracts\/[^/]+\/src\//.test(normalized) ||
    /^packages\/[^/]+\/Dockerfile$/.test(normalized)
  );
}

/**
 * Locates the 1-based line range of the `## [Unreleased]` section body in
 * `CHANGELOG.md`, stopping right before the next `## ` heading (or EOF).
 * Returns `null` when `## [Unreleased]` is missing.
 */
export function findUnreleasedBounds(changelogContent) {
  const lines = changelogContent.split(/\r?\n/);
  const startIdx = lines.findIndex((line) => line.trim() === UNRELEASED_HEADING);
  if (startIdx === -1) return null;

  let endIdx = lines.length;
  for (let i = startIdx + 1; i < lines.length; i += 1) {
    if (/^##\s+/.test(lines[i].trim())) {
      endIdx = i;
      break;
    }
  }

  return {
    headingLine: startIdx + 1,
    startLine: startIdx + 2,
    endLine: endIdx,
  };
}

/**
 * Parses added lines (`+`) and their 1-based target file line numbers from a
 * unified `git diff` of `CHANGELOG.md`.
 */
export function parseAddedLinesFromDiff(diffText) {
  if (typeof diffText !== 'string' || diffText.trim().length === 0) return [];
  const added = [];
  let newLine = 0;
  let inHunk = false;

  for (const line of diffText.split(/\r?\n/)) {
    const hunkMatch = HUNK_HEADER_PATTERN.exec(line);
    if (hunkMatch !== null) {
      newLine = Number(hunkMatch[1]);
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;

    if (line.startsWith('+') && !line.startsWith('+++')) {
      added.push({ lineNumber: newLine, content: line.slice(1) });
      newLine += 1;
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      // Deletion does not advance the new file line number.
    } else if (line.startsWith('\\')) {
      // "\ No newline at end of file" metadata line.
    } else {
      newLine += 1;
    }
  }

  return added;
}

function isMeaningfulEntryLine(content) {
  const trimmed = content.trim();
  if (trimmed.length === 0) return false;
  if (trimmed.startsWith('#')) return false;
  if (trimmed.startsWith('<!--') || trimmed.endsWith('-->')) return false;
  return true;
}

/**
 * Evaluates whether a PR satisfies the changelog policy.
 */
export function checkChangelog({
  labels = [],
  changedFiles = [],
  changelogContent = '',
  changelogDiff = '',
  prTitle = '',
}) {
  const normalizedLabels = labels.map((l) => String(l).trim()).filter(Boolean);
  const labelSet = new Set(normalizedLabels);
  const files = changedFiles.map(normalizePath).filter(Boolean);
  const matchedUserFacing = USER_FACING_LABELS.filter((label) => labelSet.has(label));

  if (labelSet.has(SKIP_CHANGELOG_LABEL)) {
    return {
      ok: true,
      status: 'skipped',
      reason: `PR carries the "${SKIP_CHANGELOG_LABEL}" label.`,
    };
  }

  const changesBehaviour = files.some(isBehaviourPath);
  const docsOnly =
    (files.length > 0 && files.every(isDocPath)) ||
    (files.length === 0 && labelSet.has('documentation') && matchedUserFacing.length === 0);

  if (docsOnly && !changesBehaviour) {
    return {
      ok: true,
      status: 'skipped',
      reason: 'Docs-only change with no behaviour changes; no CHANGELOG.md entry required.',
    };
  }

  const isChoreSignal =
    normalizedLabels.some((label) => CHORE_LABELS.has(label)) ||
    CHORE_TITLE_PATTERN.test(String(prTitle).trim());

  if (isChoreSignal && !changesBehaviour) {
    return {
      ok: true,
      status: 'skipped',
      reason: 'Chore change with no behaviour changes; no CHANGELOG.md entry required.',
    };
  }

  if (matchedUserFacing.length === 0) {
    return {
      ok: true,
      status: 'skipped',
      reason: `No user-facing label present (${USER_FACING_LABELS.join(', ')}).`,
    };
  }

  const bounds = findUnreleasedBounds(changelogContent);
  if (bounds === null) {
    return {
      ok: false,
      status: 'error',
      reason:
        `CHANGELOG.md is missing the "${UNRELEASED_HEADING}" heading. ` +
        `Restore "${UNRELEASED_HEADING}" and add an entry under ### Added / ### Changed / ### Fixed / ### Security, ` +
        `or add the "${SKIP_CHANGELOG_LABEL}" label if this PR intentionally skips the changelog.`,
    };
  }

  const addedLines = parseAddedLinesFromDiff(changelogDiff);
  const entriesInUnreleased = addedLines.filter(
    (entry) =>
      entry.lineNumber >= bounds.startLine &&
      entry.lineNumber <= bounds.endLine &&
      isMeaningfulEntryLine(entry.content),
  );

  if (entriesInUnreleased.length === 0) {
    const outsideHint =
      addedLines.length > 0
        ? ' Lines were added to CHANGELOG.md, but none were placed inside the "## [Unreleased]" section.'
        : '';
    return {
      ok: false,
      status: 'failed',
      reason:
        `PR has user-facing label(s) (${matchedUserFacing.join(', ')}) without an added entry under "${UNRELEASED_HEADING}" in CHANGELOG.md.${outsideHint}\n` +
        'Add a bullet under "## [Unreleased]" (for example under ### Added, ### Changed, ### Fixed, or ### Security):\n' +
        '  - Describe the user-facing change here.\n' +
        `Or apply the "${SKIP_CHANGELOG_LABEL}" label if this PR does not need a changelog entry.`,
    };
  }

  return {
    ok: true,
    status: 'passed',
    reason: `Found ${entriesInUnreleased.length} added line(s) under "${UNRELEASED_HEADING}" for label(s): ${matchedUserFacing.join(', ')}.`,
  };
}

/** Parses labels passed as a JSON array or comma-separated list. */
export function parseLabelsInput(raw) {
  if (typeof raw !== 'string' || raw.trim().length === 0) return [];
  const trimmed = raw.trim();
  if (trimmed.startsWith('[')) {
    const parsed = JSON.parse(trimmed);
    if (!Array.isArray(parsed)) {
      throw new Error('PR_LABELS JSON value must be an array of label names');
    }
    return parsed.map((item) => String(item).trim()).filter(Boolean);
  }
  return trimmed
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function parseCliArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      throw new Error(`unexpected positional argument "${arg}"`);
    }
    const key = arg.slice(2);
    const val = argv[i + 1];
    if (val === undefined) {
      throw new Error(`missing value for --${key}`);
    }
    out[key] = val;
    i += 1;
  }
  return out;
}

function resolveGitBaseRef(rawBase) {
  const trimmed = rawBase.trim();
  if (trimmed.length === 0 || trimmed.startsWith('-')) {
    throw new Error(`invalid base ref "${rawBase}"`);
  }
  if (
    trimmed.startsWith('origin/') ||
    trimmed.startsWith('upstream/') ||
    trimmed.startsWith('refs/') ||
    /^[0-9a-f]{7,40}$/i.test(trimmed)
  ) {
    return trimmed;
  }
  return `origin/${trimmed}`;
}

function runCli() {
  const cliArgs = parseCliArgs(process.argv.slice(2));
  const rawLabels = cliArgs.labels ?? process.env.PR_LABELS ?? '[]';
  const rawBase = cliArgs.base ?? process.env.BASE_REF ?? 'main';
  const prTitle = cliArgs.title ?? process.env.PR_TITLE ?? '';
  const changelogPath = cliArgs.changelog ?? 'CHANGELOG.md';

  const labels = parseLabelsInput(rawLabels);
  const gitBase = resolveGitBaseRef(rawBase);

  const changedFiles =
    cliArgs['changed-files'] !== undefined
      ? cliArgs['changed-files']
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : process.env.CHANGED_FILES !== undefined
        ? process.env.CHANGED_FILES.split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : execFileSync('git', ['diff', '--name-only', `${gitBase}...HEAD`], {
            encoding: 'utf8',
          })
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter(Boolean);

  const changelogContent = readFileSync(changelogPath, 'utf8');
  const changelogDiff = execFileSync(
    'git',
    ['diff', '-U0', `${gitBase}...HEAD`, '--', changelogPath],
    { encoding: 'utf8' },
  );

  const result = checkChangelog({
    labels,
    changedFiles,
    changelogContent,
    changelogDiff,
    prTitle,
  });

  if (result.ok) {
    console.log(`changelog-check (${result.status}): ${result.reason}`);
    process.exitCode = 0;
  } else {
    console.error(`::error::${result.reason.split('\n')[0]}`);
    console.error(result.reason);
    process.exitCode = 1;
  }
}

const entryPoint = process.argv[1];
if (entryPoint !== undefined && import.meta.url === pathToFileURL(entryPoint).href) {
  try {
    runCli();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`::error::changelog-check failed: ${message}`);
    process.exitCode = 1;
  }
}
