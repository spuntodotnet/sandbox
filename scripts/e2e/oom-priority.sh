#!/usr/bin/env bash
# Real-machine check: who the kernel takes when `vms.slice` is full. A database, the biggest box, stays; the box
# labelled `cloud.restartable` goes. And the rank is there after a start from the disk, a start from the RAM, and
# a restart of the daemon with boxes that were started without it.
# Run it ON the machine of scripts/up.sh, after scripts/try.sh installed this tree:
#   scripts/try.sh -- bash /tmp/oom-priority.sh      (copy this file there first)
# RANK=0 takes every rank away before the overflow: the database is then killed.
# Needs: sbx on PATH, curl, root. It deletes its boxes and puts the slice's limit back. Exit 1 if a check fails.
set -uo pipefail
fail=0; S=/run/spunto-sandbox.sock; C=/sys/fs/cgroup/vms.slice
check() { if [ "$2" = "$3" ]; then echo "ok   $1: $2"; else echo "FAIL $1: $2, expected $3"; fail=1; fi; }
idof() { sbx inspect "$1" 2>/dev/null | sed -n 's/^  "id": *"\([a-z0-9_]*\)".*/\1/p' | head -1; }
unit() { echo "spunto-fc-sbx-$(idof "$1").service"; }
pidof_() { systemctl show -p MainPID --value "$(unit "$1")"; }
adj() { cat "/proc/$(pidof_ "$1")/oom_score_adj" 2>/dev/null; }
make() { curl -s --unix-socket $S -H 'content-type: application/json' -d "{\"name\":\"$1\",\"image\":\"debian:12\",\"size\":\"$2\",\"labels\":$3}" http://x/v1/sandboxes >/dev/null
  for _ in $(seq 120); do timeout 5 sbx exec "$1" -- true </dev/null >/dev/null 2>&1 && return; sleep 0.5; done; echo "$1 did not start"; exit 1; }
settled() { for _ in $(seq 300); do sbx inspect "$1" | grep -q '"transition"' || return 0; sleep 0.2; done; return 1; }
FILL='mount -o remount,size=99% /dev/shm 2>/dev/null || mount -t tmpfs -o size=99% none /dev/shm
dd if=/dev/urandom of=/c bs=1M count=64 2>/dev/null; a=$(awk "/MemAvailable/{print int(\$2/1024)}" /proc/meminfo)
i=0; while [ $i -lt $(((a-120)/64)) ]; do cat /c; i=$((i+1)); done > /dev/shm/x'
fill() { timeout -k 1 "$2" sbx exec "$1" -- sh -c "$FILL" </dev/null >/dev/null 2>&1; }
all="o-db o-web o-dev o-ci"
clean() { for n in $all; do sbx rm $n >/dev/null 2>&1 & done; wait; }
boxes() { make o-db default '{"cloud.kind":"database"}' & make o-web nano '{"cloud.kind":"service"}' & make o-dev small '{"cloud.kind":"sandbox"}' & make o-ci small '{"cloud.kind":"sandbox","cloud.restartable":"1"}' & wait; }
ranks() { check "$1, database" "$(adj o-db)" -500; check "$1, service" "$(adj o-web)" -250; check "$1, sandbox" "$(adj o-dev)" 0; check "$1, restartable" "$(adj o-ci)" 250; }

echo "== 1. the rank"
clean; boxes; ranks "first start"
sbx pause o-db >/dev/null; settled o-db; sbx start o-db >/dev/null; settled o-db; check "started from its RAM, database" "$(adj o-db)" -500
for n in $all; do choom -n 0 -p "$(pidof_ $n)" >/dev/null; done
p=$(pidof_ o-db); systemctl restart spunto-sandboxd; for _ in $(seq 60); do [ "$(adj o-ci)" = 250 ] && break; sbx ls >/dev/null 2>&1; sleep 0.5; done
ranks "daemon restarted"; check "same VMM" "$(pidof_ o-db)" "$p"

echo "== 2. the slice is full"
M=$(systemctl show vms.slice -p MemoryMax --value)
trap 'systemctl set-property --runtime vms.slice MemoryMax=$M; clean' EXIT
for r in $(seq "${ROUNDS:-3}"); do
  [ "$r" = 1 ] || { clean; boxes; }
  fill o-db 60 & fill o-ci 60 & wait
  [ "${RANK:-1}" = 0 ] && for n in $all; do choom -n 0 -p "$(pidof_ $n)" >/dev/null; done
  echo 1 > /proc/sys/vm/drop_caches; k=$(awk '/^oom_kill /{print $2}' $C/memory.events)
  systemctl set-property --runtime vms.slice MemoryMax=$(( $(cat $C/memory.current)/1048576 + 600 ))M
  fill o-dev 25; sleep 1
  echo "     round $r, kills: $(( $(awk '/^oom_kill /{print $2}' $C/memory.events) - k )); $(for n in $all; do printf ' %s=%s' $n "$(systemctl is-active "$(unit $n)")"; done)"
  check "round $r, the database" "$(systemctl is-active "$(unit o-db)")" active
  check "round $r, the restartable one" "$(systemctl is-active "$(unit o-ci)" | sed s/failed/inactive/)" inactive
  systemctl set-property --runtime vms.slice MemoryMax=$M
done
exit $fail
