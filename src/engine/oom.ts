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
 * What a VMM's end says about the OOM killer. Three witnesses, any one is enough: systemd's own
 * verdict (`Result=oom-kill`), the unit cgroup's `oom_kill` counter read when it ended
 * (`memory.events`: systemd misses a kill the slice's ceiling made, not the unit's), and a SIGKILL
 * (`signal`/`KILL`, exit 137) — the OOM killer's only signal, but a `kill -9` by hand reads the same.
 */
export function stopReasonOf(p: { result: string; code?: string; status?: string; oomKills?: number }): StopReason | undefined {
  if (p.result === "oom-kill" || (p.oomKills ?? 0) > 0) return "oom_killed"
  // systemd says `killed`/`KILL` for a signal; a wrapper's exit 137 (128 + 9) comes as a plain status.
  if (p.code === "killed" && /^(KILL|SIGKILL|9)$/.test(p.status ?? "")) return "oom_killed"
  if (p.code === "exited" && p.status === "137") return "oom_killed"
  return undefined
}
