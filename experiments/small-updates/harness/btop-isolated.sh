#!/bin/sh
# btop shows the machine it runs on. Give it its own process, network, host-name
# and mount namespaces, and a made-up processor, so the recording shows none of ours.
# btop-isolated.sh OUT_DIR SIZE
here=$(cd "$(dirname "$0")" && pwd)
exec unshare --pid --net --uts --mount --fork sh -c '
  hostname box
  mount -t proc proc /proc
  sed -e "s/^model name.*/model name\t: Example CPU @ 3.00GHz/" -e "s/^vendor_id.*/vendor_id\t: Example/" /proc/cpuinfo > "$RECORD_HOME/cpuinfo"
  mount --bind "$RECORD_HOME/cpuinfo" /proc/cpuinfo
  for n in 1 2 3; do (exec python3 -c "
import time
while True:
    sum(range(200000)); time.sleep(0.0$n)") & done
  python3 "$0/record.py" "$1" heavy-btop "$2"' "$here" "$1" "$2"
