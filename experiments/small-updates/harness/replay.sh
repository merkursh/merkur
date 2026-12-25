#!/bin/sh
# replay.sh TEST_BINARY OUT.jsonl
#
# Replay recordings through the dataplane simulator. The environment picks the runs:
#   SMALL_LABEL       the name the results carry (default: final)
#   SMALL_DIR         directory of recordings (default: this experiment's)
#   SMALL_ONLY        comma-separated parts of names to keep
#   SMALL_RTT, SMALL_LOSS, SMALL_SEEDS   comma-separated lists
# Build the binary with `cargo test --release --locked -p merkur-dataplane --lib --no-run`.
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
SMALL_DIR=${SMALL_DIR:-$here/recordings} SMALL_OUT=$2 \
  "$1" --ignored --exact display::sim::small_updates::small_updates_replay --nocapture
