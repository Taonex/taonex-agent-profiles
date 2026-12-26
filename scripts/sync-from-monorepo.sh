#!/usr/bin/env bash
# Sync latest source files, LICENSE, and NOTICE from the taonex-cloud monorepo into this standalone repository.
set -euo pipefail
REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
MONOREPO_PKG="${1:-/Users/yuyuetao/Documents/Taonex/src/taonex-cloud/packages/agent-profiles}"

if [[ ! -d "$MONOREPO_PKG/src" ]]; then
  echo "Monorepo package not found at: $MONOREPO_PKG" >&2
  exit 1
fi

mkdir -p "$REPO_ROOT/src"
for f in "$MONOREPO_PKG"/src/*.ts; do
  [[ "$f" == *.test.ts ]] && continue
  cp "$f" "$REPO_ROOT/src/$(basename "$f")"
done
cp "$MONOREPO_PKG/LICENSE" "$REPO_ROOT/LICENSE"
[ -f "$MONOREPO_PKG/NOTICE" ] && cp "$MONOREPO_PKG/NOTICE" "$REPO_ROOT/NOTICE"
echo "Synced @taonex/agent-profiles sources from $MONOREPO_PKG"
