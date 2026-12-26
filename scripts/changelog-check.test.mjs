import { describe, expect, it } from 'vitest';
import {
  SKIP_CHANGELOG_LABEL,
  USER_FACING_LABELS,
  checkChangelog,
  findUnreleasedBounds,
  parseAddedLinesFromDiff,
  parseLabelsInput,
} from './changelog-check.mjs';

const BASE_CHANGELOG = `# Changelog

## [Unreleased]

### Added

- Existing unreleased item.

### Changed

- No changes yet.

## [0.2.0] - keylease-core

### Added

- Initial contract.
`;

const UNRELEASED_DIFF = `diff --git a/CHANGELOG.md b/CHANGELOG.md
index 1111111..2222222 100644
--- a/CHANGELOG.md
+++ b/CHANGELOG.md
@@ -7,0 +8 @@
+- Added a new feature under Unreleased.
`;

const OLD_VERSION_DIFF = `diff --git a/CHANGELOG.md b/CHANGELOG.md
index 1111111..2222222 100644
--- a/CHANGELOG.md
+++ b/CHANGELOG.md
@@ -17,0 +18 @@
+- Added a line under an old released version.
`;

const HEADING_ONLY_DIFF = `diff --git a/CHANGELOG.md b/CHANGELOG.md
index 1111111..2222222 100644
--- a/CHANGELOG.md
+++ b/CHANGELOG.md
@@ -8,0 +9,2 @@
+### Fixed
+
`;

describe('changelog-check', () => {
  it('defines user-facing labels explicitly without point/wave labels', () => {
    expect(USER_FACING_LABELS).toEqual(['enhancement', 'bug', 'security']);
  });

  it('fails when a user-facing PR has no CHANGELOG.md entry', () => {
    const result = checkChangelog({
      labels: ['enhancement', 'area/proxy', 'wave-2'],
      changedFiles: ['packages/proxy/src/server.ts'],
      changelogContent: BASE_CHANGELOG,
      changelogDiff: '',
      prTitle: 'feat(proxy): add rate limiting',
    });

    expect(result.ok).toBe(false);
    expect(result.status).toBe('failed');
    expect(result.reason).toContain('## [Unreleased]');
    expect(result.reason).toContain(SKIP_CHANGELOG_LABEL);
  });

  it.each(['enhancement', 'bug', 'security'])(
    'passes when %s label has an added entry under ## [Unreleased]',
    (label) => {
      const result = checkChangelog({
        labels: [label, 'points/150'],
        changedFiles: ['packages/cli/src/index.ts'],
        changelogContent: BASE_CHANGELOG,
        changelogDiff: UNRELEASED_DIFF,
      });

      expect(result).toMatchObject({ ok: true, status: 'passed' });
    },
  );

  it('fails when an entry is added only under an older version section', () => {
    const result = checkChangelog({
      labels: ['bug'],
      changedFiles: ['packages/proxy/src/verifier.ts'],
      changelogContent: BASE_CHANGELOG,
      changelogDiff: OLD_VERSION_DIFF,
    });

    expect(result.ok).toBe(false);
    expect(result.status).toBe('failed');
    expect(result.reason).toContain('none were placed inside');
    expect(result.reason).toContain(SKIP_CHANGELOG_LABEL);
  });

  it('fails when only a bare subsection heading, comment, or blank line is added under Unreleased', () => {
    const result = checkChangelog({
      labels: ['enhancement'],
      changedFiles: ['packages/cli/src/token.ts'],
      changelogContent: BASE_CHANGELOG,
      changelogDiff: HEADING_ONLY_DIFF,
    });

    expect(result.ok).toBe(false);
    expect(result.status).toBe('failed');

    const commentOnly = checkChangelog({
      labels: ['enhancement'],
      changedFiles: ['packages/cli/src/token.ts'],
      changelogContent: BASE_CHANGELOG,
      changelogDiff: `diff --git a/CHANGELOG.md b/CHANGELOG.md\n--- a/CHANGELOG.md\n+++ b/CHANGELOG.md\n@@ -8,0 +9,1 @@\n+<!-- placeholder comment -->\n`,
    });
    expect(commentOnly.ok).toBe(false);
    expect(commentOnly.status).toBe('failed');
  });

  it('passes when the PR carries the skip-changelog label', () => {
    const result = checkChangelog({
      labels: ['enhancement', SKIP_CHANGELOG_LABEL],
      changedFiles: ['packages/proxy/src/server.ts'],
      changelogContent: BASE_CHANGELOG,
      changelogDiff: '',
    });

    expect(result).toMatchObject({ ok: true, status: 'skipped' });
  });

  it('passes for docs-only PRs even if enhancement label is attached', () => {
    const result = checkChangelog({
      labels: ['enhancement', 'documentation', 'area/docs'],
      changedFiles: ['README.md', 'docs/migration.md'],
      changelogContent: BASE_CHANGELOG,
      changelogDiff: '',
      prTitle: 'docs: add migration guide',
    });

    expect(result).toMatchObject({ ok: true, status: 'skipped' });
  });

  it('skips chore PRs with no behaviour changes, but enforces on chore PRs that touch src', () => {
    const nonBehaviour = checkChangelog({
      labels: ['chore', 'enhancement'],
      changedFiles: ['.github/workflows/ci.yml', 'package.json'],
      changelogContent: BASE_CHANGELOG,
      changelogDiff: '',
      prTitle: 'chore: tidy ci script',
    });
    expect(nonBehaviour).toMatchObject({ ok: true, status: 'skipped' });

    const withBehaviour = checkChangelog({
      labels: ['chore', 'bug'],
      changedFiles: ['packages/proxy/src/server.ts'],
      changelogContent: BASE_CHANGELOG,
      changelogDiff: '',
      prTitle: 'chore: adjust proxy handler',
    });
    expect(withBehaviour.ok).toBe(false);
    expect(withBehaviour.status).toBe('failed');
  });

  it('passes when only point/wave/area labels are present', () => {
    const result = checkChangelog({
      labels: ['wave-1', 'points/100', 'size/trivial', 'area/ci'],
      changedFiles: ['packages/cli/src/index.ts'],
      changelogContent: BASE_CHANGELOG,
      changelogDiff: '',
    });

    expect(result).toMatchObject({ ok: true, status: 'skipped' });
  });

  it('returns a clear error when ## [Unreleased] heading is missing', () => {
    const missingHeading = `# Changelog\n\n## [0.2.0] - keylease-core\n\n- Initial.\n`;
    const result = checkChangelog({
      labels: ['enhancement'],
      changedFiles: ['contracts/keylease-core/src/lib.rs'],
      changelogContent: missingHeading,
      changelogDiff: UNRELEASED_DIFF,
    });

    expect(result.ok).toBe(false);
    expect(result.status).toBe('error');
    expect(result.reason).toContain('missing the "## [Unreleased]" heading');
  });
});

describe('diff and heading helpers', () => {
  it('finds bounds of ## [Unreleased] before next version heading', () => {
    const bounds = findUnreleasedBounds(BASE_CHANGELOG);
    expect(bounds).toEqual({
      headingLine: 3,
      startLine: 4,
      endLine: 12,
    });
  });

  it('parses added line numbers from unified diff hunks', () => {
    const added = parseAddedLinesFromDiff(UNRELEASED_DIFF);
    expect(added).toEqual([
      { lineNumber: 8, content: '- Added a new feature under Unreleased.' },
    ]);
  });

  it('parses PR_LABELS from JSON or CSV', () => {
    expect(parseLabelsInput('["enhancement","area/cli"]')).toEqual(['enhancement', 'area/cli']);
    expect(parseLabelsInput('bug, skip-changelog')).toEqual(['bug', 'skip-changelog']);
    expect(parseLabelsInput('')).toEqual([]);
  });
});
