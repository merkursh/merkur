#!/bin/bash
# matrix.sh TEST_BINARY LABEL OUT_DIR: the design TEST_BINARY was built from on every recording,
# four runs at a time, at 74 ms and 0% loss, 10 ms and 0%, and 74 ms with 1, 3 and 5% over five
# seeds, into OUT_DIR/arm-LABEL.jsonl. An earlier design is measured by building its commit.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
export here binary=$1 label=$2 parts=$3/parts
mkdir -p "$parts"
rm -f "$parts/${label}"_*.jsonl
for cond in "74 0 1" "10 0 1" "74 1,3,5 1,2,3,4,5"; do for f in "$here"/../recordings/*.mzpty; do
  echo "$(basename "$f" .mzpty) $cond"
done; done | xargs -P 4 -L 1 bash -c '
  SMALL_LABEL=$label SMALL_ONLY=$0 SMALL_RTT=$1 SMALL_LOSS=$2 SMALL_SEEDS=$3 \
    "$here/replay.sh" "$binary" "$parts/${label}_${0}_${1}_${2//,/-}.jsonl" >/dev/null'
cat "$parts/${label}"_*.jsonl > "$3/arm-$label.jsonl"
