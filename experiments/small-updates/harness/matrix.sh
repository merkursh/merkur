#!/bin/bash
# matrix.sh TEST_BINARY OUT_DIR: every arm on every recording, four runs at a time, at 74 ms and
# 0% loss, 10 ms and 0%, and 74 ms with 1, 3 and 5% over five seeds. One file per arm.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
export here binary=$1 parts=$2/parts
mkdir -p "$parts"
for cond in "74 0 1" "10 0 1" "74 1,3,5 1,2,3,4,5"; do for f in "$here"/../recordings/*.mzpty; do
  for arm in today 1 3 1+3 1+2+3 final; do echo "$arm $(basename "$f" .mzpty) $cond"; done
done; done | xargs -P 4 -L 1 bash -c '
  MERKUR_SMALL_ARM=$0 SMALL_ONLY=$1 SMALL_RTT=$2 SMALL_LOSS=$3 SMALL_SEEDS=$4 \
    "$here/replay.sh" "$binary" "$parts/${0}_${1}_${2}_${3//,/-}.jsonl" >/dev/null'
for arm in today 1 3 1+3 1+2+3 final; do cat "$parts/${arm}"_*.jsonl > "$2/arm-$arm.jsonl"; done
