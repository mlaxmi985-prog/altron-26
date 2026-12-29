#!/usr/bin/env bash
# Run every local test: web build, Python API, Rust worker.
set -euo pipefail
cd "$(dirname "$0")/.."
npm ci --silent
npm run build
python3 -m pytest -q -p no:cacheprovider tests
if command -v cargo >/dev/null; then
  cargo test --quiet --manifest-path core-worker/Cargo.toml
else
  echo "cargo not found: skipping the Rust tests"
fi
