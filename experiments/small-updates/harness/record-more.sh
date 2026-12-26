#!/bin/sh
# Record the programs of `MORE` in record.py, at both sizes: record-more.sh PRIVATE_DIR
# `train-` ones go to training/, `held-` ones to heldout/. The monitors show the machine they run
# on, so theirs go to PRIVATE_DIR, which stays out of the repository.
here=$(cd "$(dirname "$0")" && pwd)
private=$1
export RECORD_HOME=/tmp/rec PYTHONDONTWRITEBYTECODE=1
mkdir -p "$RECORD_HOME" "$here/../training" "$here/../heldout" "$private/training" "$private/heldout" "$private/measured"
names=$(cd "$here" && python3 -c 'import record; print(*[n for n in record.MORE if n not in ("train-btop", "train-htop", "held-btop-long", "held-top", "held-glances")])')
for size in 120x40 200x60; do for name in $names; do echo "$name $size"; done; done |
  xargs -P 8 -L 1 sh -c 'case $1 in train-*) d=training;; *) d=heldout;; esac
    unshare --uts sh -c "hostname box; exec python3 \"$0/record.py\" \"$0/../$d\" $1 $2" || echo "failed: $1 $2"' "$here"
monitor() { RECORD_BTOP=$4 sh "$here/btop-isolated.sh" "$private/$1" "$2" "$3" || echo "failed: $3 $2"; }
for size in 120x40 200x60; do
  monitor measured $size heavy-btop ""
  monitor heldout $size held-top "" & monitor heldout $size held-glances "" & wait
  monitor training $size train-htop ""
  monitor training $size train-btop "color_theme=\"/usr/share/btop/themes/gruvbox_dark.theme\";update_ms=1000;proc_gradient=False;graph_symbol=\"block\""
  for ext in keys mzpty; do mv "$private/training/train-btop-$size.$ext" "$private/training/train-btop-block-$size.$ext"; done
  monitor training $size train-btop "color_theme=\"/usr/share/btop/themes/paper.theme\";update_ms=1500;rounded_corners=False;proc_tree=True"
done
rm -r "$RECORD_HOME"
