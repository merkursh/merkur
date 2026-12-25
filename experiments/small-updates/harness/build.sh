#!/bin/sh
# Build the replay binary from the repository root and copy it to $1.
set -e
cargo build --release --locked -p merkur-image-worker 2>&1 | tail -1
MERKUR_IMAGE_WORKER=$PWD/target/release/merkur-image-worker cargo test --release --locked -p merkur-dataplane --lib --no-run --message-format=short 2>&1 | tee /tmp/small-build.log | grep -E "^error|: error|Executable|warning: unused" || true
exe=$(sed -n 's/.*Executable.*(\(.*\)).*/\1/p' /tmp/small-build.log); [ -n "$exe" ]; cp "$exe" "$1"
