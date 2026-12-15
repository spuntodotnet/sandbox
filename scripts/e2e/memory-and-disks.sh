#!/usr/bin/env bash
# Real-machine tests of what the fake host cannot show: RAM given back to the host (balloon, free page
# reporting) and disk space given back to the pool (discard + fstrim). Run it ON the machine of scripts/up.sh,
# after scripts/try.sh installed this tree:
#   scripts/try.sh -- bash /tmp/sbx/memory-and-disks.sh      (scripts/try.sh copies install files; scp this one first)
# It prints a table to paste in the docs; it deletes its boxes. Needs: sbx on PATH, root, ZFS pool `default`.
set -uo pipefail
ORDERS=${ORDERS:-"9 5"}           # page_reporting_order values to compare
GB=${GB:-3}                        # anonymous memory touched in the guest
SIZE=${SIZE:-default}              # 2 vCPU, 4 GB
KEEP=${KEEP:-0.02}                 # share of pages left in place (fragmented free memory)
host_rss_mb() { # resident size of a box's VMM, from the host
  local pid; pid=$(systemctl show -p MainPID --value "spunto-fc-sbx-$1" 2>/dev/null)
  [ -n "$pid" ] && [ "$pid" != 0 ] && awk '/^Rss:/{print int($2/1024)}' "/proc/$pid/smaps_rollup" 2>/dev/null || echo "?"
}
idof() { sbx inspect "$1" 2>/dev/null | sed -n 's/.*"id": *"\(sbx_[a-z0-9]*\)".*/\1/p' | head -1; }
echo "## RAM given back to the host (box of $SIZE, ${GB} GB touched then freed at random, ${KEEP} of the pages left)"
echo "| order | fresh | touched | 98 % freed | all freed |"; echo "|---|---|---|---|---|"
for order in $ORDERS; do
  name="e2e-ram-$order"; sbx rm "$name" >/dev/null 2>&1
  sbx run ubuntu:24.04 --name "$name" --size "$SIZE" -- true >/dev/null 2>&1 || { echo "| $order | run failed |"; continue; }
  id=$(idof "$name"); fresh=$(host_rss_mb "$id")
  sbx exec "$name" -- sh -c "apt-get update -qq && apt-get install -y -qq python3 >/dev/null 2>&1; echo $order > /sys/module/page_reporting/parameters/page_reporting_order" >/dev/null 2>&1
  sbx exec "$name" -- sh -c "cat > /root/frag.py" <<PY
import mmap, random, time, os
P=4096; N=$GB*(1<<30)//P
m=mmap.mmap(-1,N*P,flags=mmap.MAP_PRIVATE|mmap.MAP_ANONYMOUS)
for i in range(N): m[i*P]=1
open("/root/phase","w").write("ALLOCATED")
while not os.path.exists("/root/go1"): time.sleep(1)
random.seed(1); keep=[random.random()<$KEEP for _ in range(N)]; i=0
while i<N:
    if keep[i]: i+=1; continue
    j=i
    while j<N and not keep[j]: j+=1
    m.madvise(mmap.MADV_DONTNEED,i*P,(j-i)*P); i=j
open("/root/phase","w").write("FRAGMENTED")
while not os.path.exists("/root/go2"): time.sleep(1)
m.close(); open("/root/phase","w").write("FREED"); time.sleep(600)
PY
  sbx exec "$name" -- sh -c 'rm -f /root/go1 /root/go2 /root/phase; nohup python3 /root/frag.py >/dev/null 2>&1 &'
  wait_phase() { for _ in $(seq 1 90); do [ "$(sbx exec "$name" -- cat /root/phase 2>/dev/null)" = "$1" ] && return; sleep 2; done; }
  wait_phase ALLOCATED; sleep 5; touched=$(host_rss_mb "$id")
  sbx exec "$name" -- touch /root/go1; wait_phase FRAGMENTED; sleep 30; frag=$(host_rss_mb "$id")
  sbx exec "$name" -- touch /root/go2; wait_phase FREED; sleep 30; freed=$(host_rss_mb "$id")
  echo "| $order | ${fresh} MB | ${touched} MB | ${frag} MB | ${freed} MB |"
  sbx rm "$name" >/dev/null 2>&1
done

echo; echo "## Disk space given back to the pool (discard + fstrim)"
name=e2e-disk; sbx rm "$name" >/dev/null 2>&1
sbx run ubuntu:24.04 --name "$name" -- true >/dev/null 2>&1
id=$(idof "$name"); ws="default/spunto/ws/$id"
used() { zfs get -Hp -o value referenced "$ws" 2>/dev/null | awk '{printf "%d", $1/1048576}'; }
echo "discard_max_bytes in the guest: $(sbx exec "$name" -- cat /sys/block/vdb/queue/discard_max_bytes 2>/dev/null)"
a=$(used)
sbx exec "$name" -- sh -c 'dd if=/dev/urandom of=/workspace/big bs=1M count=2048 2>/dev/null; sync'; b=$(used)
sbx exec "$name" -- sh -c 'rm /workspace/big; sync; fstrim -v /workspace'; sleep 5; c=$(used)
echo "| zvol referenced | empty | after 2 GB written | after rm + fstrim |"; echo "|---|---|---|---|"; echo "| $ws | ${a} MB | ${b} MB | ${c} MB |"
sbx rm "$name" >/dev/null 2>&1
