#!/bin/sh
# replay.sh TEST_BINARY OUT.jsonl
#
# Replay recordings through the dataplane simulator. The environment picks the runs:
#   SMALL_LABEL       the name the results carry (default: final)
#   SMALL_DIR         directory of recordings (default: this experiment's)
#   SMALL_ONLY        comma-separated parts of names to keep
#   SMALL_RTT, SMALL_LOSS, SMALL_SEEDS   comma-separated lists
#   SMALL_HZ          the browser's refresh rate, at which it asks for states; unset, it takes
#                     every state the daemon can make, which no browser does (floods!)
#   SMALL_TURN_MS     how long a daemon turn takes; unset, every PTY write is a turn of its own
#   SMALL_MEASURED    set, the daemon knows the path's true round trip and refresh rate, as a
#                     session does; unset, it believes 20 ms and 60 Hz
# Build the binary with `cargo test --release --locked -p merkur-dataplane --lib --no-run`.
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
SMALL_DIR=${SMALL_DIR:-$here/recordings} SMALL_OUT=$2 \
  "$1" --ignored --exact display::sim::small_updates::small_updates_replay --nocapture
