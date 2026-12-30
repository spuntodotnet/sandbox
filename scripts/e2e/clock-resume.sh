#!/usr/bin/env bash
# Real-machine test of a box's clock after a resume (SPUNTO_FC_CLOCK_SYNC): left 327 s late once resumed, it is set again
# within a minute, once, and never goes back by more than the init's own second. Debian (node:24, for a whole perl) idle and busy, a fork, and Alpine
# (no perl: it keeps the clock it has). Run ON the machine of scripts/up.sh (as root) after scripts/try.sh.
set -u
E=/etc/spunto-sandbox/sandboxd.env; B=/.spunto/busybox; r=0
grep -q '^SPUNTO_FC_CLOCK_SYNC=300' $E || { echo SPUNTO_FC_CLOCK_SYNC=300 >> $E; systemctl restart spunto-sandboxd; sleep 3; }
run() { local n=$1; shift; timeout 30 sbx exec "$n" -- "$@" </dev/null; }
off() { local a b c; a=$(date +%s%3N); b=$(run "$1" $B date +%s); c=$(date +%s%3N); echo $(((a + c) / 2000 - b)); } # s the box is late
near() { [ "$2" -ge -2 ] && [ "$2" -le 2 ] && echo "ok  $1: $2 s late" || { echo "KO  $1: $2 s late"; r=1; }; }
# Every 20 ms: the steps of the clock, against CLOCK_MONOTONIC.
WATCH='use Time::HiRes qw(time sleep clock_gettime CLOCK_MONOTONIC); $|=1; my ($t,$m)=(time,clock_gettime(CLOCK_MONOTONIC)); while(1){sleep 0.02; my ($a,$b)=(time,clock_gettime(CLOCK_MONOTONIC)); my $d=($a-$t)-($b-$m); printf "%+.2f\n",$d if abs($d)>0.05; ($t,$m)=($a,$b)}'
one() {
  local n=$1 image=$2 busy=$3
  sbx run "$image" --name "$n" --size small -- true >/dev/null 2>&1
  [ "$busy" = 1 ] && run "$n" $B sh -c "for i in 1 2 3 4 5; do $B setsid $B sh -c 'while :; do :; done' >/dev/null 2>&1 & done"
  [ "$image" = alpine:3.20 ] || run "$n" sh -c "setsid perl -e '$WATCH' > /steps 2>&1 < /dev/null &"
  sbx pause "$n" >/dev/null; sleep 20; sbx resume "$n" >/dev/null
  sleep 1 # the init is done, the loop has not looked yet (nearly always)
  run "$n" sh -c "$B date -s @\$((\$($B date +%s) - 327)) >/dev/null"
  echo "    $n: made $(off "$n") s late"; sleep 45
  if [ "$image" = alpine:3.20 ]; then echo "    $n, no perl: $(off "$n") s late, as before"; else near "$n, 45 s later" "$(off "$n")"; echo "    $n steps: $(run "$n" $B tr '\n' ' ' < /dev/null 2>/dev/null; run "$n" sh -c 'tr "\n" " " < /steps')"; fi
  [ "$n" = cidle ] && { sbx fork "$n" --name "$n-f" >/dev/null; sleep 40; near "$n-f, a fork" "$(off "$n-f")"; echo "    fork log: $(run "$n-f" $B sh -c "$B grep spunto-clock /var/log/spunto-bootstrap.log" | tr '\n' ';')"; sbx rm "$n-f" >/dev/null; }
  echo "    $n log: $(run "$n" $B sh -c "$B grep spunto-clock /var/log/spunto-bootstrap.log" | tr '\n' ';')"
  sbx rm "$n" >/dev/null; return $r
}
pids=(); one cidle node:24 0 & pids+=($!); one cbusy node:24 1 & pids+=($!); one calpine alpine:3.20 0 & pids+=($!)
for p in "${pids[@]}"; do wait "$p" || r=1; done; [ $r = 0 ] && echo "all ok" || echo KO; exit $r
