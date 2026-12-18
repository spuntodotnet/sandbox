#!/usr/bin/env bash
# Compare SPUNTO_FC_DRIVE_CACHE=unsafe and =writeback on a host with KVM (run as root on the daemon's machine).
# For each setting it restarts the daemon with that value, boots a fresh box, and measures inside it:
#   1. sequential write: dd conv=fdatasync (MB/s as dd reports it)
#   2. fsync latency: N SQLite transactions (WAL), synchronous=FULL and NORMAL: median and p99, in ms
#   3. boot time: sbx run until its first command answers answers
# Nothing here has been run by its author (no KVM where it was written): read the numbers as the first ones.
# Usage: scripts/bench/drive-cache.sh [-n 500] [-s 1024]   (-n transactions, -s MiB for dd)
# Needs: sbx, systemctl, python3 in the box's image (sqlite3 module); override the image with IMAGE=.
set -euo pipefail
N=500; SIZE=1024; IMAGE=${IMAGE:-python:3-slim}; UNIT=${UNIT:-spunto-sandboxd}
while getopts "n:s:" o; do case $o in n) N=$OPTARG ;; s) SIZE=$OPTARG ;; *) exit 2 ;; esac; done
DROPIN=/etc/systemd/system/$UNIT.service.d/zz-drive-cache.conf
cleanup() { rm -f "$DROPIN"; systemctl daemon-reload; systemctl restart "$UNIT" || true; [ -z "${BOX:-}" ] || sbx rm "$BOX" >/dev/null 2>&1 || true; }
trap cleanup EXIT

SQL=$(cat <<'PY'
import sqlite3, sys, time, statistics
n, sync = int(sys.argv[1]), sys.argv[2]
db = sqlite3.connect("/root/bench.db", isolation_level=None)
db.execute("pragma journal_mode=wal"); db.execute(f"pragma synchronous={sync}")
db.execute("create table if not exists t(i integer, v text)")
lat = []
for i in range(n):
    t = time.perf_counter(); db.execute("begin"); db.execute("insert into t values(?, hex(randomblob(256)))", (i,)); db.execute("commit")
    lat.append((time.perf_counter() - t) * 1000)
lat.sort()
print(f"sqlite wal synchronous={sync} n={n} median_ms={statistics.median(lat):.3f} p99_ms={lat[int(n*0.99)-1]:.3f}")
PY
)

for mode in unsafe writeback; do
  echo "== SPUNTO_FC_DRIVE_CACHE=$mode =="
  mkdir -p "$(dirname "$DROPIN")"
  printf '[Service]\nEnvironment=SPUNTO_FC_DRIVE_CACHE=%s\n' "$mode" >"$DROPIN"
  systemctl daemon-reload; systemctl restart "$UNIT"; sleep 3
  t0=$(date +%s.%N)
  BOX="bench-$mode-$$"
  sbx run "$IMAGE" --name "$BOX" -- true >/dev/null
  t1=$(date +%s.%N)
  printf 'boot: %.2f s (sbx run to first command)\n' "$(echo "$t1 - $t0" | bc -l)"
  sbx exec "$BOX" -- sh -c "dd if=/dev/zero of=/root/dd.bin bs=1M count=$SIZE conv=fdatasync 2>&1 | tail -1; rm -f /root/dd.bin"
  for sync in full normal; do
    sbx exec "$BOX" -- python3 -c "$SQL" "$N" "$sync"
  done
  sbx rm "$BOX" >/dev/null; BOX=
done
echo "Done. The daemon is back on its own setting."
