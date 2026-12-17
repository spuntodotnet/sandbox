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

/**
 * The preamble that starts the loop, `""` when it is off. Idle = the 1-minute load average under 0.10
 * (`0.0x`) at the time of the look, `Active(file)+Inactive(file)` over the floor (not `Cached`, which
 * counts tmpfs and shared memory that `drop_caches` cannot free). It `sync`s first so dirty pages are
 * clean enough to go. Busybox's applets only; a detached subshell of the bootstrap's session, so a new
 * identity stops it with the rest (the bootstrap starts it again).
 */
export function idleReclaimOf(env: { every?: number; floorMib?: number } = {}): string {
  const every = env.every ?? idleReclaimEvery()
  if (!every) return ""
  const floorKb = (env.floorMib ?? idleReclaimFloorMib()) * 1024
  return [
    "# spunto idle reclaim",
    "(",
    "B=/.spunto/busybox",
    `while $B sleep ${every}; do`,
    "  read l1 _ < /proc/loadavg",
    "  case $l1 in 0.0[0-9]) ;; *) continue ;; esac",
    "  f=0; while read k v _; do case $k in 'Active(file):'|'Inactive(file):') f=$((f + v)) ;; esac; done < /proc/meminfo",
    `  [ "$f" -ge ${floorKb} ] || continue`,
    "  $B sync; echo 1 > /proc/sys/vm/drop_caches",
    "done",
    ") < /dev/null > /dev/null 2>&1 &",
    "",
  ].join("\n")
}
