#!/usr/bin/env node
/**
 * Lightweight markdown consistency check for README.md and docs/ (#299).
 *
 * No dependencies. Validates, reporting `file:line` for every issue:
 * - table row widths against the header row, including separator rows
 *   (a separator cell must be dashes with optional alignment colons);
 * - fenced code blocks are closed with a matching fence;
 * - relative links/images point at files that exist (external URLs and
 *   in-page anchors are left to the lychee link check);
 * - no trailing whitespace.
 *
 * Usage: node scripts/check-markdown.mjs [file-or-dir ...]
 * Defaults to README.md and docs/. Exits 1 when any issue is found.
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const FENCE = /^(\s{0,3})(`{3,}|~{3,})/;
const SEPARATOR_CELL = /^:?-{3,}:?$/;
const LINK = /!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+["'][^"']*["'])?\s*\)/g;

/** Split a table row into cells, ignoring escaped pipes and code spans. */
export function splitTableRow(line) {
  const cells = [];
  let cell = '';
  let inCode = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '\\' && line[i + 1] === '|') {
      cell += '|';
      i += 1;
    } else if (ch === '`') {
      inCode = !inCode;
      cell += ch;
    } else if (ch === '|' && !inCode) {
      cells.push(cell);
      cell = '';
    } else {
      cell += ch;
    }
  }
  cells.push(cell);
  // Drop the empty artefacts of leading/trailing pipes.
  if (cells.length > 1 && cells[0].trim() === '') cells.shift();
  if (cells.length > 1 && cells[cells.length - 1].trim() === '') cells.pop();
  return cells.map((c) => c.trim());
}

function isSeparatorRow(line) {
  if (!line.includes('-') || !line.includes('|')) return false;
  const cells = splitTableRow(line);
  // Separator-ish: every cell is dashes/colons (possibly malformed, e.g.
  // "-x-"), so invalid cells get reported instead of silently ignored.
  return cells.length > 0 && cells.every((c) => /^-+$/.test(c) || (/^[-:][-\w:]*[-:]$/.test(c) && c.includes('-')));
}

/**
 * Check one markdown document. `fileExists(target)` resolves a relative
 * link target (already stripped of anchor/query) for broken-link checks;
 * pass null to skip link checking.
 * Returns [{ line, message }].
 */
export function checkMarkdown(content, fileExists = null) {
  const issues = [];
  const lines = content.split('\n');
  let fence = null; // { marker, line }
  let tableWidth = null; // header cell count of the table being read

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const lineNo = i + 1;

    if (/[ \t]$/.test(line)) {
      issues.push({ line: lineNo, message: 'trailing whitespace' });
    }

    const fenceMatch = line.match(FENCE);
    if (fenceMatch) {
      const marker = fenceMatch[2];
      const rest = line.slice(fenceMatch[0].length).trim();
      if (fence === null) {
        // A backtick fence's info string may not contain backticks.
        if (marker[0] === '~' || !rest.includes('`')) fence = { marker, line: lineNo };
      } else if (
        marker[0] === fence.marker[0] &&
        marker.length >= fence.marker.length &&
        rest === '' // a closing fence carries no info string
      ) {
        fence = null;
      }
      tableWidth = null;
      continue;
    }
    if (fence !== null) continue; // inside a code block: no table/link checks

    // Table handling: a pipe row followed by a separator row opens a table.
    if (tableWidth !== null) {
      if (line.includes('|') && line.trim() !== '') {
        const width = splitTableRow(line).length;
        if (width !== tableWidth) {
          issues.push({
            line: lineNo,
            message: `table row has ${width} cell(s), header has ${tableWidth}`,
          });
        }
        continue;
      }
      tableWidth = null; // blank or non-table line ends the table
    }
    if (line.includes('|') && i + 1 < lines.length && isSeparatorRow(lines[i + 1])) {
      const headerWidth = splitTableRow(line).length;
      const separator = splitTableRow(lines[i + 1]);
      if (separator.length !== headerWidth) {
        issues.push({
          line: lineNo + 1,
          message: `table separator has ${separator.length} cell(s), header has ${headerWidth}`,
        });
      }
      for (const cell of separator) {
        if (!SEPARATOR_CELL.test(cell)) {
          issues.push({
            line: lineNo + 1,
            message: `invalid table separator cell "${cell}" (want ---, :---, ---: or :---:)`,
          });
        }
      }
      tableWidth = headerWidth;
      i += 1; // separator row consumed (its trailing whitespace was checked above? no: check it)
      if (/[ \t]$/.test(lines[i])) {
        issues.push({ line: i + 1, message: 'trailing whitespace' });
      }
      continue;
    }

    if (fileExists !== null) {
      for (const match of line.matchAll(LINK)) {
        const target = match[1];
        if (/^(https?:|mailto:|tel:|#)/i.test(target)) continue;
        const path = decodeURIComponent(target.split('#')[0].split('?')[0]);
        if (path === '') continue;
        if (!fileExists(path)) {
          issues.push({ line: lineNo, message: `broken relative link: ${target}` });
        }
      }
    }
  }

  if (fence !== null) {
    issues.push({ line: fence.line, message: 'unclosed fenced code block' });
  }
  return issues.sort((a, b) => a.line - b.line);
}

function collectMarkdownFiles(paths) {
  const files = [];
  for (const path of paths) {
    if (statSync(path).isDirectory()) {
      for (const entry of readdirSync(path, { recursive: true })) {
        if (entry.endsWith('.md')) files.push(join(path, entry));
      }
    } else {
      files.push(path);
    }
  }
  return files.sort();
}

/** Regexes from .lycheeignore (intentional placeholders etc.), if present. */
function loadIgnorePatterns() {
  if (!existsSync('.lycheeignore')) return [];
  return readFileSync('.lycheeignore', 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('#'))
    .map((l) => new RegExp(l));
}

function main(argv) {
  const targets = argv.length > 0 ? argv : ['README.md', 'docs'];
  const ignore = loadIgnorePatterns();
  let failures = 0;
  for (const file of collectMarkdownFiles(targets)) {
    const content = readFileSync(file, 'utf8');
    const dir = dirname(resolve(file));
    const issues = checkMarkdown(content, (target) => {
      const absolute = resolve(dir, target);
      const repoRelative = absolute.startsWith(`${process.cwd()}/`)
        ? absolute.slice(process.cwd().length + 1)
        : target;
      return existsSync(absolute) || ignore.some((re) => re.test(repoRelative));
    });
    for (const issue of issues) {
      console.error(`${file}:${issue.line}: ${issue.message}`);
      failures += 1;
    }
  }
  if (failures > 0) {
    console.error(`check-markdown: ${failures} issue(s) found`);
    process.exit(1);
  }
  console.log('check-markdown: OK');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2));
}
