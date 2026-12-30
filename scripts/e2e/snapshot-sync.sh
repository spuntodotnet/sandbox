#!/usr/bin/env bash
# Real-machine test of the guest's sync before a disks-only snapshot (BUG-122). Run ON the machine of scripts/up.sh (as root).
set -u
one() { # name, image, what to do before the snapshot
  local n=$1 image=$2; shift 2
  sbx rm "$n" >/dev/null 2>&1
  sbx run "$image" --name "$n" -- true >/dev/null 2>&1
  "$@" "$n" >/dev/null 2>&1
  sbx exec "$n" -- sh -c 'echo kept > /m; head -c 20000000 /dev/urandom > /b; sha256sum /b > /s'
  ${THEN:-nothing} "$n" >/dev/null 2>&1
  local t0=$(date +%s%N) said ms
  said=$(sbx snapshot "$n" --name "$n-d" --disks-only | tail -1); ms=$((($(date +%s%N) - t0) / 1000000))
  echo "$n: $(sbx run --from "$n-d" --name "$n-c" -- sh -c 'cat /m; sha256sum -c /s' 2>&1 | tail -2 | tr '\n' ' ') (${ms} ms) ${said}"
  sbx snapshots rm "$n-d" >/dev/null; sbx rm "$n" "$n-c" >/dev/null 2>&1
}
nothing() { :; }
restarted() { sbx stop "$1"; sbx start "$1"; }
resumed() { sbx pause "$1"; sbx resume "$1"; }
twice() { for i in 1 2 3; do sbx snapshot "$1" --name "$1-$i" --disks-only; sbx snapshots rm "$1-$i"; done; }
stuck() { # stops the box's agent, from the box (that exec never ends, and `sbx` hands SIGTERM to the box: SIGKILL)
  timeout -s KILL 3 sbx exec "$1" -- /.spunto/busybox sh -c 'B=/.spunto/busybox; kill -STOP $($B netstat -ltnp | $B sed -n "s/.*:47771 .* \([0-9]*\)\/.*/\1/p")'; }
one y-debian debian:12 nothing & one y-alpine alpine:3.20 nothing & one y-reboot debian:12 restarted & one y-resume debian:12 resumed &
one y-twice debian:12 twice & wait
echo "== its agent stuck: copied after 10 s all the same, and said"; THEN=stuck one y-stuck debian:12 nothing
