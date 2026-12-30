#!/usr/bin/env bash
# Real-machine check: a box whose RAM is full is neither killed while it writes to its disk as fast as it can,
# nor when it is paused (the host's cache of both writes counts in its unit's memory limit).
# Run it ON the machine of scripts/up.sh, after scripts/try.sh installed this tree:
#   scripts/try.sh -- bash /tmp/memory-high.sh      (copy this file there first)
# HIGH=0 takes the lower limit away: most boxes are then killed, in one or the other part.
# Needs: sbx on PATH, root. It deletes its boxes. Exit 1 on the first failed check.
set -uo pipefail
fail=0; names="e2e-high1 e2e-high2 e2e-high3"
check() { if "${@:2}"; then echo "ok   $1"; else echo "FAIL $1"; fail=1; fi; }
idof() { sbx inspect "$1" 2>/dev/null | sed -n 's/^  "id": *"\([a-z0-9_]*\)".*/\1/p' | head -1; }
cgof() { echo "/sys/fs/cgroup$(systemctl show -p ControlGroup --value "spunto-fc-sbx-$(idof "$1").service")"; }
event() { sed -n "s/^$2 //p" "$1/memory.events" 2>/dev/null; }
in_box() { timeout -k 2 "$1" sbx exec "$2" -- sh -c "$3" </dev/null >/dev/null 2>&1; }
settled() { for _ in $(seq 600); do sbx inspect "$1" | grep -q '"transition"' || return 0; sleep 0.1; done; return 1; }
FILL='mount -o remount,size=99% /dev/shm 2>/dev/null || mount -t tmpfs -o size=99% none /dev/shm
dd if=/dev/urandom of=/c bs=1M count=64; a=$(awk "/MemAvailable/{print int(\$2/1024)}" /proc/meminfo)
i=0; while [ $i -lt $(((a-120)/64)) ]; do cat /c; i=$((i+1)); done > /dev/shm/x; echo kept > /dev/shm/mark'
WRITE='dd if=/dev/urandom of=/c bs=1M count=48; for w in 1 2 3 4; do timeout 40 sh -c "while :; do cat /c; done > /root/f$w" & done; wait'

fresh() {
  for n in $names; do ( sbx rm "$n" >/dev/null 2>&1; sbx run debian:12 --name "$n" --size small -- true </dev/null >/dev/null 2>&1
    [ "${HIGH:-1}" = 0 ] && systemctl set-property --runtime "spunto-fc-sbx-$(idof "$n").service" MemoryHigh=infinity ) & done; wait
}

echo "== 1. RAM full, then a pause and a start"
fresh
for n in $names; do ( in_box 60 "$n" "$FILL"; sbx pause "$n" >/dev/null 2>&1; settled "$n"; sbx start "$n" >/dev/null 2>&1 ) & done; wait
for n in $names; do check "$n: its memory is back" in_box 20 "$n" 'grep -q kept /dev/shm/mark'; done

echo "== 2. four writers, 40 s"
fresh
for n in $names; do in_box 45 "$n" "$WRITE" & done; wait
for n in $names; do
  c=$(cgof "$n"); echo "     $n: high $(event "$c" high) max $(event "$c" max)"
  check "$n: running" bash -c "sbx inspect $n | grep -q '\"state\": \"running\"'"
  check "$n: slowed, never at the limit that kills" test "$(event "$c" high)" -gt 0 -a "$(event "$c" max)" = 0
done
for n in $names; do sbx rm "$n" >/dev/null 2>&1; done
exit $fail
