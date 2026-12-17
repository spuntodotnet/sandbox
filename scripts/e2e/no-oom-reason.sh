#!/usr/bin/env bash
# Real-machine check (PR #61): a stop or a destroy asked for never ends with `reason: "oom_killed"` in
# `sbx inspect`, even when the VMM is SIGKILLed; and a SIGKILL by hand (kill -9) is an error WITHOUT a reason.
# Run it ON the machine of scripts/up.sh, after scripts/try.sh installed this tree:
#   scripts/try.sh -- bash /tmp/sbx/no-oom-reason.sh      (copy this file there first, like memory-and-disks.sh)
# Needs: sbx on PATH, root. It deletes its boxes. Exit 1 on the first failed check.
set -uo pipefail
fail=0
has_reason() { sbx inspect "$1" 2>/dev/null | grep -q '"reason"'; }
state_of() { sbx inspect "$1" 2>/dev/null | sed -n 's/^  "state": *"\([a-z]*\)".*/\1/p' | head -1; }
idof() { sbx inspect "$1" 2>/dev/null | sed -n 's/^  "id": *"\([a-z0-9_]*\)".*/\1/p' | head -1; }
check() { if "${@:2}"; then echo "ok   $1"; else echo "FAIL $1"; fail=1; fi; }
no_reason() { ! has_reason "$1"; }
n=e2e-noreason
sbx rm "$n" >/dev/null 2>&1
sbx run ubuntu:24.04 --name "$n" --size nano -- true >/dev/null 2>&1 || { echo "run failed"; exit 1; }
id=$(idof "$n"); unit="spunto-fc-sbx-$id"

echo "== 1. stop, then destroy"
sbx stop "$n" >/dev/null 2>&1; sleep 3
check "after stop: no reason" no_reason "$n"
sbx start "$n" >/dev/null 2>&1
sbx stop "$n" >/dev/null 2>&1 &
sleep 0.2; systemctl kill -s KILL "$unit" 2>/dev/null   # SIGKILL forced in the middle of the stop
wait; sleep 3
check "stop with SIGKILL forced: no reason" no_reason "$n"
check "stop with SIGKILL forced: not an error" test "$(state_of "$n")" != error
sbx start "$n" >/dev/null 2>&1
sbx rm "$n" >/dev/null 2>&1 &
sleep 0.2; systemctl kill -s KILL "$unit" 2>/dev/null
wait; sleep 3
check "destroy with SIGKILL forced: gone, no reason left" bash -c "! sbx inspect $n 2>/dev/null | grep -q '\"reason\"'"

echo "== 2. kill -9 by hand: an error, no reason"
sbx run ubuntu:24.04 --name "$n" --size nano -- true >/dev/null 2>&1 || { echo "run failed"; exit 1; }
id=$(idof "$n"); unit="spunto-fc-sbx-$id"
systemctl kill -s KILL "$unit"; sleep 3
check "kill -9: state error" test "$(state_of "$n")" = error
check "kill -9: no reason (not proven OOM)" no_reason "$n"
sbx stop "$n" >/dev/null 2>&1; sleep 2
check "then a stop: no more error" test "$(state_of "$n")" != error
check "then a stop: no reason" no_reason "$n"
sbx rm "$n" >/dev/null 2>&1
exit $fail
