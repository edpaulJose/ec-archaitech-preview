#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT_DIR"

if ! command -v fnm >/dev/null 2>&1; then
  echo "EC ArchAItect requires fnm in PATH to select Node.js 26.13.0." >&2
  echo "Install/configure fnm, then run ./run-local.sh again. Dependencies are not installed automatically." >&2
  exit 127
fi

exec fnm exec --using=26.13.0 node apps/local-workspace/src/cli.mjs start
