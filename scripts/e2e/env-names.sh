#!/usr/bin/env bash
# Real-machine test of a box's env that has the names the guest's init uses (`B`, `SH`, `AGENTPID`…): Debian, Alpine and
# an image with no shell, through a cold boot, a pause, a stop and a fork. Run ON the machine of scripts/up.sh (as root).
#   env-names.sh                     this tree, installed by scripts/try.sh
#   env-names.sh <old dir> <new dir> and the boxes there are at an upgrade: each dir has install.sh, sandboxd.mjs, sbx.mjs, sbx-agent
set -u
S=/run/spunto-sandbox.sock; sbx() { timeout 60 "$(type -P sbx)" "$@"; }; B=/.spunto/busybox; r=0
post() { curl -s -m 60 --unix-socket $S -H 'Content-Type: application/json' -X POST "http://x$1" -d "$2"; }
run() { local n=$1; shift; timeout 20 "$(type -P sbx)" exec "$n" -- "$@" </dev/null; }
say() { if [ "$2" = "$3" ]; then echo "ok  $1"; else echo "KO  $1: got '$2', expected '$3'"; r=1; fi; }
up() { for _ in $(seq "${2:-60}"); do [ "$(run "$1" $B echo up 2>/dev/null)" = up ] && { echo up; return; }; sleep 0.5; done; echo mute; }
NAMES="B SH AGENTPID AGENTSIG RESUMED PIDF GEN FAILED a b e g h i m n p s t v D S sum tok now"
ENV=$(for k in $NAMES; do printf '"%s":"it'"'"'s /%s",' "$k" "$k"; done)
create() { post /v1/sandboxes "{\"name\":\"$1\",\"image\":\"$2\",\"size\":\"nano\",\"env\":{${3%,}}}" >/dev/null; }
seen() { local got; got=$(run "$1" $B env); for k in $NAMES; do echo "$got" | grep -qxF "$k=it's /$k" || printf '%s ' "$k"; done; }
pidfile() { run "$1" $B sh -c "$B grep -c agent.mjs /proc/\$($B cat /run/spunto/agent.pid)/cmdline" 2>/dev/null; }
one() {
  local n=$1; create "$n" "$2" "$ENV"
  say "$n: cold boot" "$(up "$n")" up; say "$n: names missing or changed" "$(seen "$n")" ""; say "$n: the agent's pid where the init looks" "$(pidfile "$n")" 1
  run "$n" $B sh -c "$B setsid $B sleep 7777 >/dev/null 2>&1 &"
  sbx pause "$n" >/dev/null; sbx resume "$n" >/dev/null
  say "$n: resumed" "$(up "$n")" up; sleep 2; say "$n: its processes went on" "$(run "$n" $B pgrep -f 'sleep 7777' | wc -l)" 1
  sbx fork "$n" --name "$n-f" >/dev/null; say "$n: fork" "$(up "$n-f")" up; say "$n: fork, names" "$(seen "$n-f")" ""; say "$n: fork, processes" "$(run "$n-f" $B pgrep -f 'sleep 7777' | wc -l)" 1
  sbx pause "$n-f" >/dev/null; sbx resume "$n-f" >/dev/null; say "$n: fork, resumed" "$(up "$n-f")" up; sleep 2; say "$n: fork, processes went on" "$(run "$n-f" $B pgrep -f 'sleep 7777' | wc -l)" 1
  sbx stop "$n" >/dev/null; sbx start "$n" >/dev/null; say "$n: stopped, started" "$(up "$n")" up; say "$n: names" "$(seen "$n")" ""
  sbx rm "$n-f" >/dev/null; sbx rm "$n" >/dev/null; return $r
}
if [ $# = 2 ]; then
  sh "$1/install.sh" --from "$1" >/dev/null 2>&1; sleep 2
  # The create of a mute box never answers: not waited for.
  create omute debian:12 '"B":"client"' & create oshell debian:12 '"SH":"client"' & create olive debian:12 '"a":"x","e":"y","GEN":"z","IFS":":"'
  say "before: B" "$(up omute 16)" mute; say "before: SH" "$(up oshell 4)" mute; say "before: others" "$(up olive)" up
  run olive $B sh -c "$B setsid $B sleep 7777 >/dev/null 2>&1 &"; sbx pause olive >/dev/null
  sh "$2/install.sh" --from "$2" >/dev/null 2>&1; sleep 2
  sbx resume olive >/dev/null; say "upgrade: a paused box resumes" "$(up olive)" up; sleep 2; say "upgrade: its processes went on" "$(run olive $B pgrep -f 'sleep 7777' | wc -l)" 1
  for n in omute oshell; do sbx stop $n >/dev/null; sbx start $n >/dev/null; say "upgrade: $n, stopped then started" "$(up $n)" up; done
  # `SH`, not `B`: a box keeps the bootstrap of its create, and sandboxd's had a `B` of its own until then.
  say "upgrade: the value" "$(run oshell $B sh -c 'echo $SH')" client
  kill %1 %2 2>/dev/null; for n in omute oshell olive; do sbx rm $n >/dev/null; done
fi
pids=(); for x in "debian debian:12" "alpine alpine:3.20" "noshell gcr.io/distroless/static-debian12:latest"; do set -- $x; one "n$1" "$2" & pids+=($!); done
for p in "${pids[@]}"; do wait "$p" || r=1; done
[ $r = 0 ] && echo "all ok" || echo KO; exit $r
