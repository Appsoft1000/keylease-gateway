import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function fail(message) {
  console.error(`::error::${message}`);
  process.exitCode = 1;
}

function readJson(relativePath) {
  try {
    return JSON.parse(fs.readFileSync(path.join(repoRoot, relativePath), 'utf8'));
  } catch (error) {
    fail(`Unable to read ${relativePath}: ${error.message}`);
    return null;
  }
}

const rootManifest = readJson('package.json');
if (rootManifest) {
  if (rootManifest.license !== 'MIT') {
    fail(`package.json license must be "MIT" (found ${JSON.stringify(rootManifest.license)}).`);
  }
  if (rootManifest.private !== true) {
    fail('package.json private must be true for the monorepo root.');
  }
}

const packagesDir = path.join(repoRoot, 'packages');
for (const entry of fs.readdirSync(packagesDir, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  const relativePath = path.posix.join('packages', entry.name, 'package.json');
  const manifest = readJson(relativePath);
  if (!manifest) continue;
  if (manifest.license !== 'MIT') {
    fail(`${relativePath} license must be "MIT" (found ${JSON.stringify(manifest.license)}).`);
  }
  if (manifest.private !== false) {
    fail(`${relativePath} private must be false because the package is publishable.`);
  }
}

let license;
try {
  license = fs.readFileSync(path.join(repoRoot, 'LICENSE'), 'utf8').replace(/\r\n/g, '\n');
} catch (error) {
  fail(`Unable to read LICENSE: ${error.message}`);
}

if (license) {
  const normalized = license.replace(/\s+/g, ' ').trim();
  const requiredText = [
    'MIT License',
    'Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction',
    'THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED',
    'LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE',
  ];
  for (const text of requiredText) {
    if (!normalized.includes(text)) {
      fail(`LICENSE does not contain the MIT license text (missing "${text}").`);
      break;
    }
  }
}
