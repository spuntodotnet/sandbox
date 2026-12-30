#!/usr/bin/env bash
# Real-machine test of `volumes: []` (one disk): create, discard (the pool gets the space back), grow, pause/resume,
# snapshot of its disks, RAM snapshot, fork, and a copy from each. Run ON the machine of scripts/up.sh (as root) after try.sh.
set -u
S=/run/spunto-sandbox.sock
P=default/spunto
post() { curl -s --unix-socket $S -H 'Content-Type: application/json' -X "${2:-POST}" "http://x$3" -d "$1"; echo; }
used() { zfs list -H -p -o used "$1" 2>/dev/null | awk '{printf "%.0f MB", $1/1048576}'; }
idof() { sbx inspect "$1" | sed -n 's/^  "id": *"\([a-z0-9_]*\)".*/\1/p' | head -1; }
echo "== 1. create with volumes: []"
post '{"name":"one1","image":"ubuntu:24.04","volumes":[]}' POST /v1/sandboxes
sbx exec one1 -- sh -c 'ls /dev/vd*; mount | grep -c " /workspace " ; df -h / | tail -1'
ID=$(idof one1); echo "id $ID"; zfs list -H -o name | grep -E "/$ID|ws/" | head
echo "== 2. discard: write 2 GB, delete, fstrim; the zvol's used"
echo "before: $(used $P/vms/sbx-$ID-root)"
sbx exec one1 -- sh -c 'dd if=/dev/urandom of=/root/big bs=1M count=2048 status=none; sync'
echo "written: $(used $P/vms/sbx-$ID-root)"
sbx exec one1 -- sh -c 'rm /root/big; sync; fstrim -v / 2>&1'
sleep 3; echo "trimmed: $(used $P/vms/sbx-$ID-root)"
echo "== 3. grow root to 60 GB (the small size has 40)"
post '{"disk":"root","gb":60}' POST /v1/sandboxes/one1/grow
sbx exec one1 -- sh -c 'df -h / | tail -1'
echo "== 4. pause / resume"
sbx exec one1 -- sh -c 'echo kept > /root/m; nohup sleep 1000 >/dev/null 2>&1 </dev/null &'
sbx pause one1 && sbx resume one1 && sbx exec one1 -- sh -c 'cat /root/m; pgrep -c sleep'
echo "== 5. snapshot disks only, then a box from it"
sbx snapshot one1 --name one-disks --disks-only
sbx run --from one-disks --name one2 -- sh -c 'cat /root/m; ls /dev/vd*; mount | grep -c " /workspace "'
echo "== 6. RAM snapshot (0.6.6), then a box from it"
sbx snapshot one1 --name one-ram
sbx run --from one-ram --name one3 -- sh -c 'cat /root/m; ls /dev/vd*; pgrep -c sleep'
echo "== 7. fork"
sbx fork one1 --name one4
sbx exec one4 -- sh -c 'cat /root/m; ls /dev/vd*; pgrep -c sleep'
echo "== 8. datasets under ws/ for these boxes (expected none)"
zfs list -H -o name | grep -E "ws/" | head
sbx ls
sbx rm one1 one2 one3 one4 >/dev/null 2>&1
sbx snapshots rm one-disks >/dev/null 2>&1; sbx snapshots rm one-ram >/dev/null 2>&1
echo "== done"; zfs list -H -o name | grep -E "ws/" | head
