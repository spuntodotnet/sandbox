#!/usr/bin/env bash
# Real-daemon test of `volumes` through the daemon socket: the shape Spunto Cloud sends with every create (no size),
# a real data volume, no volumes at all, and a refusal. Run ON the machine of scripts/up.sh (as root) after try.sh.
set -u
S=/run/spunto-sandbox.sock
post() { curl -s --unix-socket $S -H 'Content-Type: application/json' -X POST http://x/v1/sandboxes -d "$1"; echo; }
echo "== 1. Cloud's exact shape (volumes: [{name:workspace,path:/workspace}])"
post '{"name":"leg1","image":"ubuntu:24.04","volumes":[{"name":"workspace","path":"/workspace"}]}'
sbx exec leg1 -- sh -c 'df -h /workspace | tail -1; mount | grep workspace | head -1; ls /dev/vd*'
echo "== 2. zfs"; zfs list -H -o name,volsize | grep -E "ws/|vol/" 
echo "== 3. a real volume + resources"
post '{"name":"vol1","image":"ubuntu:24.04","volumes":[{"name":"data","size":2,"mount":"/data","persist":"keep"}]}'
sbx exec vol1 -- sh -c 'df -h /data | tail -1; ls /dev/vd*; mountpoint /workspace; echo test > /data/f && sync && cat /data/f'
echo "== 4. destroy keepVolumes then create again with the same sandboxId: through the engine, not this script"
echo "== 5. no volumes at all"
post '{"name":"none1","image":"ubuntu:24.04"}'
sbx exec none1 -- sh -c 'df -h /workspace | tail -1'
echo "== 6. refused: size missing on a data volume"
post '{"name":"bad1","image":"ubuntu:24.04","volumes":[{"name":"data","path":"/data"}]}'
sbx rm leg1 vol1 none1 >/dev/null 2>&1; zfs list -H -o name | grep -E "ws/|vol/" | head
