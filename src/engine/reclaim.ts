// ── The guest's page cache, given back when the box is idle ─────────────────
//
// Free page reporting returns what the guest *frees*; the page cache is not free: a box that built
// something keeps gigabytes of it (~4 GB per agent) and the host keeps them resident for as long as
// the box lives. What was compared (2026-12-17) to make it go:
//
//  - `vm.vfs_cache_pressure`: only dentries and inodes, never the pages of files. No.
//  - `vm.min_free_kbytes`: a reserve of a few watermarks, not a ceiling on the cache — to push 4 GB out
//    it would have to hold 4 GB free for ever, which the box's own processes need. No.
//  - `memory.high` of a cgroup: the guest has no cgroup for the user's processes (the platform's
//    bootstrap, Docker, systemd inside the box each have theirs); moving them would be the most
//    intrusive of all, and it throttles a *busy* box (builds) to save RAM on an idle one. No.
//  - the host through the API: Firecracker has no page-cache call; inflating then deflating the
//    balloon makes the guest's own reclaim choose, but needs the balloon's statistics (polling) and
//    a decision per box from the host. A candidate for later, not for a first change.
//  - `drop_caches=1` when the box is idle: only clean file pages, nothing of a process; its cost is a
//    cold read afterwards (the host's own cache usually still holds it), and an idle box is exactly
//    when no one waits for it. Chosen, with a floor so that a small cache is left alone.
//
// Prudence added after review: a CI job between two steps looks idle (load ~0) yet is about to read what
// it just wrote, so after each drop the loop waits a cooldown; and `sync` is gone (`drop_caches=1` takes
// only clean pages anyway): a box with much Dirty+Writeback is left alone until it has written it out.
//
// It runs in the box as a loop of the bootstrap's preamble (through MMDS, like the volumes' mounts:
// never in the init, whose hash is every image's). Spunto's guest agent is not this repository's Go
// one, so a shell loop of busybox's applets is what reaches every box.

/** Seconds between two looks, `SPUNTO_FC_IDLE_RECLAIM`; 0, unset or anything else: off (the default). At least 60. */
export function idleReclaimEvery(raw = process.env.SPUNTO_FC_IDLE_RECLAIM): number {
  const v = (raw ?? "").trim()
  if (!/^[0-9]{1,6}$/.test(v)) return 0
  const n = Number(v)
  return n === 0 ? 0 : Math.max(60, n)
}

/** The file cache (MiB) a box must hold before it is worth a drop, `SPUNTO_FC_IDLE_RECLAIM_MIN_MB`; default 512. */
export function idleReclaimFloorMib(raw = process.env.SPUNTO_FC_IDLE_RECLAIM_MIN_MB): number {
  const v = (raw ?? "").trim()
  return /^[0-9]{1,6}$/.test(v) ? Number(v) : 512
}

/** Seconds the loop waits after a drop before it looks again, `SPUNTO_FC_IDLE_RECLAIM_COOLDOWN`; default 1800 (0 = none). */
export function idleReclaimCooldown(raw = process.env.SPUNTO_FC_IDLE_RECLAIM_COOLDOWN): number {
  const v = (raw ?? "").trim()
  return /^[0-9]{1,6}$/.test(v) ? Number(v) : 1800
}

/** Above this much `Dirty`+`Writeback` (MiB) the box is still writing: no drop. */
export const IDLE_RECLAIM_MAX_DIRTY_MIB = 32

/**
 * The shell that prints the one line of a reclaim pass (variables of the loop: `f`/`g` = file pages in kB
 * before/after, `t0`/`t1` = /proc/uptime before/after). The figure is `Active(file)+Inactive(file)` of
 * /proc/meminfo, not `Cached` (tmpfs and shared memory count there and a drop cannot free them).
 * Line: `[spunto-reclaim] box=<hostname> freed=<MiB> file_before=<MiB> file_after=<MiB> took=<ms>ms`.
 * It goes to /dev/console: the box's serial console, i.e. the journal of the unit `spunto-fc-<handle>` on
 * the host (`journalctl -u spunto-fc-<handle>`), and to the box's /var/log/spunto-bootstrap.log.
 */
export const RECLAIM_LINE =
  'u0=${t0%.*}${t0#*.}; u1=${t1%.*}${t1#*.}; echo "[spunto-reclaim] box=$(hostname) freed=$(((f - g) / 1024))MiB file_before=$((f / 1024))MiB file_after=$((g / 1024))MiB took=$(((u1 - u0) * 10))ms"'

/**
 * The preamble that starts the loop, `""` when it is off. Idle = the 1-minute load average under 0.10
 * (`0.0x`) at the time of the look, `Active(file)+Inactive(file)` over the floor (not `Cached`, which
 * counts tmpfs and shared memory that `drop_caches` cannot free), and `Dirty`+`Writeback` under
 * 32 MiB (`IDLE_RECLAIM_MAX_DIRTY_MIB`). No `sync`: `drop_caches=1` frees clean pages only. After a drop it sleeps the
 * cooldown. One loop per box: its pid is in /run/spunto/reclaim.pid, and a bootstrap that starts again
 * (the init restarts it when it exits) finds the loop alive and starts none. It logs to the bootstrap's
 * log (a line at start, one per drop, `RECLAIM_LINE`, also on the console). A missing /proc skips the look, the loop goes on. Busybox's
 * applets only; a detached subshell, started again by the bootstrap after a new identity stops it.
 */
export function idleReclaimOf(env: { every?: number; floorMib?: number; cooldown?: number } = {}): string {
  const every = env.every ?? idleReclaimEvery()
  if (!every) return ""
  const floorKb = (env.floorMib ?? idleReclaimFloorMib()) * 1024
  const cooldown = env.cooldown ?? idleReclaimCooldown()
  const dirtyKb = IDLE_RECLAIM_MAX_DIRTY_MIB * 1024
  return [
    "# spunto idle reclaim",
    "(",
    "B=/.spunto/busybox",
    "P=/run/spunto/reclaim.pid",
    "$B mkdir -p /run/spunto",
    "# Already running (the bootstrap started again): leave it be.",
    "if [ -s $P ] && o=$($B cat $P) && [ -n \"$o\" ] && kill -0 \"$o\" 2>/dev/null; then exit 0; fi",
    "$B sh -c 'echo $PPID' > $P",
    `echo "[spunto-reclaim] started: every ${every}s, floor ${floorKb / 1024} MiB, cooldown ${cooldown}s, pid $($B cat $P)"`,
    `while $B sleep ${every}; do`,
    "  [ -r /proc/loadavg ] && [ -r /proc/meminfo ] || continue",
    "  read l1 _ < /proc/loadavg",
    "  case $l1 in 0.0[0-9]) ;; *) continue ;; esac",
    "  f=0; d=0; while read k v _; do case $k in 'Active(file):'|'Inactive(file):') f=$((f + v)) ;; 'Dirty:'|'Writeback:') d=$((d + v)) ;; esac; done < /proc/meminfo",
    `  [ "$f" -ge ${floorKb} ] || continue`,
    `  [ "$d" -le ${dirtyKb} ] || continue`,
    "  read t0 _ < /proc/uptime",
    "  echo 1 > /proc/sys/vm/drop_caches || continue",
    "  read t1 _ < /proc/uptime",
    "  g=0; while read k v _; do case $k in 'Active(file):'|'Inactive(file):') g=$((g + v)) ;; esac; done < /proc/meminfo",
    // /proc/uptime is "secs.cc" (centiseconds): drop the dot, ×10 = ms (10 ms resolution).
    `  m="$(${RECLAIM_LINE})"`,
    '  echo "$m"; echo "$m" > /dev/console 2>/dev/null',
    `  echo "[spunto-reclaim] dirty $((d / 1024)) MiB, load $l1; next look in ${cooldown}s"`,
    `  [ ${cooldown} -gt 0 ] && $B sleep ${cooldown}`,
    "done",
    ") < /dev/null >> /var/log/spunto-bootstrap.log 2>&1 &",
    "",
  ].join("\n")
}
