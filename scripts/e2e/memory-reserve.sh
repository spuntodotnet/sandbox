#!/usr/bin/env bash
# Real-machine check: many boxes started one after the other, each taking half of its RAM a little later. With
# SPUNTO_FC_ADMIT_RESERVE_MB the last ones are refused and the kernel kills none; a service and a database still start.
# Run it ON the machine of scripts/up.sh (32 GB), after scripts/try.sh installed this tree:
#   scripts/try.sh -- bash /tmp/memory-reserve.sh      (copy this file there first)
# RESERVE=0 is the engine without it: every box is accepted, and some are killed.
# Needs: sbx on PATH, curl, root. It deletes its boxes and puts the daemon's settings back. Exit 1 if a check fails.
set -uo pipefail
fail=0; S=/run/spunto-sandbox.sock; C=/sys/fs/cgroup/vms.slice; N=${N:-16}; D=/etc/systemd/system/spunto-sandboxd.service.d/e2e-reserve.conf
check() { if "${@:2}"; then echo "ok   $1"; else echo "FAIL $1"; fail=1; fi; }
make() { curl -s -o "/tmp/r-$1" -w '%{http_code}' --unix-socket $S -H 'content-type: application/json' -d "{\"name\":\"$1\",\"image\":\"debian:12\",\"size\":\"$2\",\"labels\":{\"cloud.kind\":\"$3\"}}" http://x/v1/sandboxes; }
kills() { awk '/^oom_kill /{print $2}' $C/memory.events; }
names() { sbx ls 2>/dev/null | grep -oE '\br-[a-z0-9]+\b' | sort -u; }
clean() { for n in $(names); do sbx rm "$n" >/dev/null 2>&1 & done; wait; }
settings() { mkdir -p "$(dirname $D)"; printf '[Service]\nEnvironment=SPUNTO_FC_OVERCOMMIT=3 SPUNTO_FC_ADMIT_RESERVE_MB=%s SPUNTO_FC_ADMIT_FLOOR_MB=2048\n' "$1" > $D; systemctl daemon-reload; systemctl restart spunto-sandboxd; until sbx ls >/dev/null 2>&1; do sleep 0.3; done; }
trap 'clean; rm -f $D; systemctl daemon-reload; systemctl restart spunto-sandboxd' EXIT
GROW='sleep 8; mount -o remount,size=99% /dev/shm 2>/dev/null || mount -t tmpfs -o size=99% none /dev/shm
dd if=/dev/urandom of=/c bs=1M count=64 2>/dev/null; i=0; while [ $i -lt 30 ]; do cat /c; i=$((i+1)); done > /dev/shm/x; sleep 300'
settings "${RESERVE:-5120}"; clean
k=$(kills); in=0; out=0; t=$(date +%s)
for i in $(seq "$N"); do
  if [ "$(make "r-$i" default sandbox)" -lt 300 ]; then in=$((in+1))
    ( for _ in $(seq 60); do timeout 400 sbx exec "r-$i" -- sh -c "$GROW" </dev/null >/dev/null 2>&1 && break; sleep 0.5; [ -e /tmp/r-end ] && break; done ) &
  else out=$((out+1)); last=$(cat "/tmp/r-r-$i"); fi
  sleep 2
done
echo "     $in accepted, $out refused in $(( $(date +%s) - t )) s; the last: ${last:-none}"
sleep 14
echo "     the slice: $(( $(cat $C/memory.current) / 1048576 )) MB of $(( $(cat $C/memory.max) / 1048576 )), kills: $(( $(kills) - k ))"
check "no box killed" test "$(kills)" = "$k"
check "a service starts" test "$(make r-web small service)" -lt 300
check "a database starts" test "$(make r-db small database)" -lt 300
touch /tmp/r-end; pkill -f 'sbx exec r-'; wait 2>/dev/null; rm -f /tmp/r-end /tmp/r-r-*
exit $fail
