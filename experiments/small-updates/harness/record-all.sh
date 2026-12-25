#!/bin/sh
# Record every scenario at both sizes: record-all.sh. Twelve run at once; all but
# the heavy ones are idle nearly all the time.
here=$(cd "$(dirname "$0")" && pwd)
export RECORD_HOME=$(mktemp -d)
mkdir -p "$here/../recordings" "$here/../training"
for size in 120x40 200x60; do
  for name in bash-typing nvim-insert vim-motions password fast-typist spinner status-clock tui-input idle-prompt cyrillic \
    train-shell train-repl train-vim train-fast train-accents train-progress train-dots train-monitor train-form; do
    echo "$name $size"
  done
done > "$RECORD_HOME/light"
for size in 120x40 200x60; do
  for name in heavy-gitlog heavy-bat heavy-btop heavy-flood heavy-gradient; do echo "$name $size"; done
done > "$RECORD_HOME/heavy"
run='case $1 in heavy-btop) sh "$0/btop-isolated.sh" "$0/../recordings" $2; exit;; train-*) d=training;; *) d=recordings;; esac; python3 "$0/record.py" "$0/../$d" $1 $2 || echo "failed: $1 $2"'
xargs -P 12 -L 1 sh -c "$run" "$here" < "$RECORD_HOME/light"
xargs -P 1 -L 1 sh -c "$run" "$here" < "$RECORD_HOME/heavy"
rm -r "$RECORD_HOME"
