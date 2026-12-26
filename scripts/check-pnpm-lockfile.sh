#!/usr/bin/env bash
set -euo pipefail

repo_root="$(git rev-parse --show-toplevel)"
cd "$repo_root"

package_lockfiles="$(git ls-files -- ':(glob)**/package-lock.json')"
if [[ -n "$package_lockfiles" ]]; then
  printf '%s\n' "$package_lockfiles"
  echo "::error::Remove tracked package-lock.json files; use pnpm install from the workspace root."
  exit 1
fi

if ! pnpm install --frozen-lockfile; then
  echo "::error::pnpm install --frozen-lockfile failed. If dependencies changed, run 'pnpm install' and commit the updated pnpm-lock.yaml."
  exit 1
fi

if ! git diff --exit-code -- pnpm-lock.yaml; then
  echo "::error::pnpm-lock.yaml changed during the frozen install. Run 'pnpm install' and commit the updated lockfile."
  exit 1
fi
