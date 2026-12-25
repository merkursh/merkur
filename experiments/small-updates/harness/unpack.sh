#!/bin/sh
# Restore the raw recordings the replay reads.
cd "$(dirname "$0")/.." && xz -dk recordings/*.xz training/*.xz
