#!/bin/bash
# echo-pairs.sh LOSS SEEDS BINARY "NAME=VALUE ..."...
# Echo delay of each environment, and its difference from the first over the same seeds.
set -eu
loss=$1 seeds=$2 binary=$3; shift 3
out=$(mktemp -d); trap 'rm -rf "$out"' EXIT
i=0
for environment in "$@"; do
  i=$((i + 1))
  seq 1 "$seeds" | xargs -P4 -I{} env $environment LOSS="$loss" SEED={} KEYS=150 \
    "$binary" --ignored --exact echo --nocapture 2>/dev/null | grep '^{' > "$out/$i"
done
python3 - "$out" "$@" <<'P'
import json, statistics as st, sys
base = None
for i, name in enumerate(sys.argv[2:], 1):
    runs = {run["seed"]: run for run in map(json.loads, open(f"{sys.argv[1]}/{i}"))}
    base = base or runs
    print(name, len(runs))
    for q in ("p50", "p95", "p99", "max", "mean"):
        apart = [runs[s][q] - base[s][q] for s in runs if s in base]
        error = 2 * st.stdev(apart) / len(apart) ** 0.5
        print(f"  {q}: {st.mean(r[q] for r in runs.values()):.1f}, {st.mean(apart):+.1f} +/- {error:.1f}")
P
