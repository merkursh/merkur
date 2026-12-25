#!/bin/sh
# Build the replay binary from the repository root and copy it to $1.
set -e
worker=$(cargo build --release --locked -p merkur-image-worker --message-format=json 2>/dev/null | sed -n 's/.*"executable":"\([^"]*\)".*/\1/p' | tail -1)
MERKUR_IMAGE_WORKER=$worker cargo test --release --locked -p merkur-dataplane --lib --no-run --message-format=short 2>&1 | tee /tmp/small-build.log | grep -E "^error|: error|Executable|warning: unused" || true
exe=$(sed -n 's/.*Executable.*(\(.*\)).*/\1/p' /tmp/small-build.log); [ -n "$exe" ]; cp "$exe" "$1"
