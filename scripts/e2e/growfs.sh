#!/usr/bin/env bash
# Real-machine test of the boxes' growfs: an image with perl, two without, one with no shell. Each: the size at the
# boot, a grow while it runs (system disk, then a volume), one while it is stopped, a file's sum
# at the end, no filesystem ever beyond its disk. Run ON the machine of scripts/up.sh (as root) after scripts/try.sh.
set -u
S=/run/spunto-sandbox.sock; B=/.spunto/busybox
post() { curl -s --unix-socket $S -H 'Content-Type: application/json' -X POST "http://x$1" -d "$2"; }
run() { local n=$1; shift; timeout 60 sbx exec "$n" -- "$@" </dev/null; }
mib() { run "$1" $B df -m "$2" | tail -1 | awk '{print $2}'; }
now() { date +%s%3N; }
one() {
  local n=$1 image=$2 ko=0
  check() { if [ "$2" -ge "$3" ] && [ "$2" -le "$4" ]; then echo "$n ok  $1: $2 MiB"; else echo "$n KO  $1: $2 MiB, expected $3 to $4"; ko=1; fi; }
  post /v1/sandboxes "{\"name\":\"$n\",\"image\":\"$image\",\"volumes\":[{\"name\":\"data\",\"size\":2,\"mount\":\"/data\",\"persist\":\"keep\"}]}" >/dev/null
  for _ in $(seq 90); do run "$n" $B true >/dev/null 2>&1 && break; sleep 1; done
  sleep 1; check "boot, a 40 GB disk" "$(mib "$n" /)" 39000 41000
  run "$n" $B sh -c "$B dd if=/dev/urandom of=/data/f bs=1M count=200 2>/dev/null; $B cp /data/f /f; $B sync; $B sha256sum /f | $B cut -c1-64 > /sum"
  # Written to while it grows.
  run "$n" $B sh -c "for i in 1 2 3 4 5 6; do $B dd if=/dev/zero of=/w bs=1M count=100 2>/dev/null; done" & local w=$!
  post "/v1/sandboxes/$n/grow" '{"disk":"root","gb":60}' >/dev/null; local t0; t0=$(now)
  while [ "$(mib "$n" /)" -lt 58000 ] && [ $(($(now) - t0)) -lt 20000 ]; do :; done
  check "running, 40 to 60 GB, seen after $(($(now) - t0)) ms" "$(mib "$n" /)" 58000 61500; wait $w
  post "/v1/sandboxes/$n/grow" '{"disk":"data","gb":5}' >/dev/null; sleep 1
  check "running, a volume from 2 to 5 GB" "$(mib "$n" /data)" 4700 5120
  sbx stop "$n" >/dev/null; post "/v1/sandboxes/$n/grow" '{"disk":"root","gb":70}' >/dev/null; sbx start "$n" >/dev/null; sleep 2
  check "stopped, 60 to 70 GB, started" "$(mib "$n" /)" 68000 71700
  sbx stop "$n" >/dev/null; sbx start "$n" >/dev/null; sleep 2
  check "started again, nothing to do" "$(mib "$n" /)" 68000 71700
  [ "$(run "$n" $B sh -c "[ \"\$($B cat /sum)\" = \"\$($B sha256sum /f | $B cut -c1-64)\" ] && $B cmp /f /data/f && echo same")" = same ] && echo "$n ok  data intact" || { echo "$n KO  data"; ko=1; }
  echo "$n -- growfs running: $(run "$n" $B sh -c "$B ps | $B grep -c '[g]rowfs watch'")"
  sbx logs "$n" 2>/dev/null | grep -E 'spunto-growfs|could not grow|EXT4-fs (error|warning)|resized' | sed "s/^/$n -- /"
  sbx rm "$n" >/dev/null 2>&1; return $ko
}
pids=()
for x in "alpine alpine:3.20" "debian debian:12" "ubuntu ubuntu:24.04" "noshell gcr.io/distroless/static-debian12:latest"; do
  set -- $x; one "g$1" "$2" & pids+=($!)
done
r=0; for p in "${pids[@]}"; do wait "$p" || r=1; done
zfs list -H -o name -r default/spunto | grep -E '(ws|vol|vms)/.' && echo "left behind" || echo "nothing left"
[ $r = 0 ] && echo "all ok" || echo "KO"; exit $r
