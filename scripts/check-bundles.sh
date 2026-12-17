#!/bin/sh
set -eu

for pkg in plugins/*/package.json; do
  [ -f "$pkg" ] || continue
  bun run --cwd "${pkg%/package.json}" build
done

git --no-pager diff --exit-code --stat HEAD
untracked=$(git ls-files --others --exclude-standard -- ':(glob)plugins/**/*.mjs')
if [ -n "$untracked" ]; then
  echo "Untracked generated .mjs files found:" >&2
  printf '%s\n' "$untracked" >&2
  exit 1
fi
