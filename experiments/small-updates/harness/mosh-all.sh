#!/bin/sh
# Every recording, three repeats, at 0 and 3% loss: mosh-all.sh OUT.jsonl [JOBS]. A run whose
# player wrote more than 25 ms late is discarded and made again.
here=$(cd "$(dirname "$0")" && pwd)
for loss in 0 3; do for seed in 1 2 3; do for f in "$here"/../recordings/*.mzpty; do
  echo "$f $loss $seed"
done; done; done | xargs -P "${2:-10}" -L 1 sh -c '
  for attempt in 1 2 3 4; do
    line=$(python3 "$0/mosh.py" "$1" 74 "$2" "$3")
    late=$(printf "%s" "$line" | sed "s/.*late_ms\": //; s/[.}].*//")
    if [ "${late:-999}" -le 25 ]; then printf "%s\n" "$line"; exit; fi
    echo "late $1 $late" >&2
  done' "$here" > "$1"
