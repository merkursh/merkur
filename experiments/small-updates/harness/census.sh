#!/bin/sh
# census.sh BINARY ARMS OUT GRID [ONLY] [DIR]
E=$(cd "$(dirname "$0")/.." && pwd)
MERKUR_SMALL_ARMS=$2 MERKUR_SMALL_OUT=$3 MERKUR_SMALL_GRID=$4 MERKUR_SMALL_ONLY=$5 MERKUR_SMALL_DIR=${6:-$E/recordings} "$1" --ignored --exact display::sim::small_census::small_census 2>&1 | grep -E "panicked|test result|FAILED" 
