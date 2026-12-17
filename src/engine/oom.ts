/**
 * The OOM killer, as the engine reads it: pure parsers of what the kernel writes (`memory.events`,
 * `/proc/meminfo`) and the mapping from how a VMM ended to a reason `describe` gives. No I/O here.
 */

/** A cgroup's `memory.events` (`low 0\nhigh 0\nmax 12\noom 3\noom_kill 3`) as counters; a line not `key N` is skipped. */
export function parseMemoryEvents(text: string): Record<string, number> {
  const out: Record<string, number> = {}
  for (const line of text.split("\n")) {
    const m = /^(\w+)\s+(\d+)\s*$/.exec(line)
    if (m) out[m[1]!] = Number(m[2])
  }
  return out
}

/** The kills the kernel counted in a `memory.events` (the cgroup's, its children's included): 0 when it says none. */
export const oomKillsOf = (text: string) => parseMemoryEvents(text).oom_kill ?? 0

/** `MemAvailable` of a `/proc/meminfo`, in bytes — undefined when the line is missing (a kernel before 3.14). */
export function memAvailableOf(text: string): number | undefined {
  const kb = /^MemAvailable:\s+(\d+) kB$/m.exec(text)?.[1]
  return kb === undefined ? undefined : Number(kb) * 1024
}

/** Why a box's VMM is gone, as `describe` says it (`reason`): the only one so far. */
export type StopReason = "oom_killed"

/**
 * What a VMM's end says about the OOM killer. Two witnesses, each a proof, any one is enough: systemd's
 * own verdict (`Result=oom-kill`), and the unit cgroup's `oom_kill` counter read when the unit ended
 * (`memory.events`: systemd misses a kill the slice's ceiling made, not the unit's). The cgroup is the
 * unit's own, created with it and collected with it (`--collect`), so the counter starts at 0 and a
 * non-zero value is an increase during this unit's life. A SIGKILL / exit 137 alone is NOT a proof: a
 * `kill -9` by hand, or systemd's own SIGKILL after a stop's timeout, reads the same — it stays an
 * error without a reason (`code`/`status` are kept in the signature for callers, and ignored).
 */
export function stopReasonOf(p: { result: string; code?: string; status?: string; oomKills?: number }): StopReason | undefined {
  return p.result === "oom-kill" || (p.oomKills ?? 0) > 0 ? "oom_killed" : undefined
}
