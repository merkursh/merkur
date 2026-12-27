#!/bin/bash
# strikes.sh LOSS SEEDS BINARY RECORDING "NAME=VALUE ..."...
# How often a client left idle for a minute under loss dials another carrier.
set -eu
loss=$1 seeds=$2 binary=$3 recording=$4; shift 4
for environment in "$@"; do
  out=$(mktemp -d)
  seq 1 "$seeds" | xargs -P4 -I{} sh -c "mkdir $out/{}; env $environment LOSS=$loss SEED={} \
    CENSUS_TRACE=$out/{} CENSUS=$recording $binary --ignored --exact census --nocapture >/dev/null 2>&1"
  python3 - "$environment" "$out" <<'P'
import glob, sys
extra = []
for trace in glob.glob(sys.argv[2] + "/*/*.trace"):
    rows = (line.split() for line in open(trace))
    extra.append(len({row[2].split("-")[0] for row in rows if row[1] == "browser>edge"}) - 3)
print(sys.argv[1], "runs", len(extra), "runs with any", sum(n > 0 for n in extra), "connections", sum(extra))
P
  rm -rf "$out"
done
