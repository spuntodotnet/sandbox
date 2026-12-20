#!/usr/bin/env bash
# Real-machine test of a sized volume named `workspace` (what a platform sends instead of the implicit /workspace):
# pause, grow, RAM snapshot, fork, disks-only snapshot, and a box from each. Run ON the machine of scripts/up.sh (as root) after try.sh.
set -u
S=/run/spunto-sandbox.sock
post() { curl -s --unix-socket $S -H 'Content-Type: application/json' -X "${2:-POST}" "http://x$3" -d "$1"; echo; }
echo "== 1. create with { name: workspace, size: 3, mount: /workspace, persist: keep }"
post '{"name":"wv1","image":"ubuntu:24.04","volumes":[{"name":"workspace","size":3,"mount":"/workspace","persist":"keep"}]}' POST /v1/sandboxes
sbx exec wv1 -- sh -c 'echo wv-ok > /workspace/f; sync; ls /dev/vd*; df -h /workspace | tail -1; pwd'
zfs list -H -o name,volsize | grep -E "ws/|vol/"
echo "== 2. pause / resume"
sbx exec wv1 -- sh -c 'nohup sleep 1000 >/dev/null 2>&1 </dev/null &'
sbx pause wv1 && sbx resume wv1 && sbx exec wv1 -- sh -c 'cat /workspace/f; pgrep -c sleep'
echo "== 3. grow workspace to 5 (disk/gb)"
post '{"disk":"workspace","gb":5}' POST /v1/sandboxes/wv1/grow
echo "== 4. RAM snapshot, then a box from it"
sbx snapshot wv1 --name wv-ram
sbx run --from wv-ram --name wv2 -- sh -c 'cat /workspace/f; df -h /workspace | tail -1; pgrep -c sleep'
echo "== 5. fork"
sbx fork wv1 --name wv3
sbx exec wv3 -- sh -c 'cat /workspace/f; pgrep -c sleep'
echo "== 6. disks only"
sbx snapshot wv1 --name wv-disks --disks-only
sbx run --from wv-disks --name wv4 -- sh -c 'cat /workspace/f; df -h /workspace | tail -1'
zfs list -H -o name | grep -E "ws/" 
sbx ls
sbx rm wv1 wv2 wv3 wv4 >/dev/null 2>&1; sbx snapshots rm wv-ram >/dev/null 2>&1; sbx snapshots rm wv-disks >/dev/null 2>&1
echo "== done"; zfs list -H -o name | grep -E "ws/|vol/" | head
