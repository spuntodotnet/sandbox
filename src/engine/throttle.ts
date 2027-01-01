import { execFile } from "node:child_process"
import { readFileSync } from "node:fs"
import { setTimeout as sleep } from "node:timers/promises"
import { SCRATCH } from "./config"
import { ok, run } from "./host-commands"
import { mark, step } from "./trace"
import { SandboxError } from "./types"
import { unitOf } from "./vmm"

// ── How fast a pause writes ─────────────────────────────────────────────────

const MB = 1e6
const said = new Set<string>()
const warnOnce = (msg: string) => void (said.has(msg) || (said.add(msg), console.warn(`[firecracker] ${msg}`)))

/**
 * `SPUNTO_FC_PAUSE_WRITE_MB_S`: what a pause may write a second, in MB (10^6 bytes), at each of its two steps — the RAM into
 * SCRATCH, then from there into the pool. 0 (the default): as fast as the disks go, which the other boxes feel. Not for a
 * copy of a running box (`freeze`): it is paused, in use, until the first step is over.
 */
export function pauseWriteRate(raw = process.env.SPUNTO_FC_PAUSE_WRITE_MB_S): number {
  const v = (raw ?? "").trim()
  const n = Number(v)
  if (Number.isFinite(n) && n >= 0) return n
  warnOnce(`SPUNTO_FC_PAUSE_WRITE_MB_S=${v}: not a number of MB a second, taken for 0 (no limit)`)
  return 0
}

/** `base`, and twice the time `bytes` take at `rate`: a slow pause must not be cut for being slow. */
export const timeoutFor = (base: number, bytes: number, rate: number) => base + (rate ? Math.ceil((2 * bytes) / (rate * MB)) * 1000 : 0)

/**
 * The VMM of `handle` writes `rate` MB/s at most to the disk SCRATCH is on; 0 lets go of it. By its cgroup (`io.max`),
 * which holds its buffered writes too on ext4; systemd finds the disk under the path, an md mirror included. Not its own disks:
 * ZFS writes those from threads of its own, which no cgroup holds. False: not limited (SCRATCH on ZFS has no such
 * disk), said once; the pause goes on without.
 */
export async function limitScratch(handle: string, rate: number): Promise<boolean> {
  const value = rate ? `${SCRATCH} ${Math.max(1, Math.round(rate * MB))}` : ""
  try {
    await run("systemctl", ["set-property", "--runtime", unitOf(handle), `IOWriteBandwidthMax=${value}`])
    return true
  } catch (err) {
    if (rate) warnOnce(`the first step of a pause is not limited: ${err instanceof Error ? err.message : err}`)
    return false
  }
}

/**
 * The limit of one pause, for both of its steps, until it is let go: at its end, or as soon as someone waits for the box
 * (`hasten`). Its neighbours then feel the rest of it, as they do without a limit: the one who waits comes first.
 */
export class Brake {
  /** Aborted once let go. */
  private gone = new AbortController()
  private limiting?: Promise<boolean>
  private ended?: Promise<void>
  /** When it was let go, `performance.now()`. */
  releasedAt?: number
  constructor(
    private handle: string,
    private full = pauseWriteRate(),
  ) {
    if (full) brakes.set(handle, this)
  }
  /** MB/s, 0 once let go. */
  get rate() {
    return this.gone.signal.aborted ? 0 : this.full
  }
  get signal(): AbortSignal {
    return this.gone.signal
  }
  async limitScratch() {
    if (!this.rate) return
    this.limiting = limitScratch(this.handle, this.rate)
    await this.limiting
  }
  /** Once, whoever asks: the unit's name is the one of the box's next start, no order may reach it late. */
  release(): Promise<void> {
    return (this.ended ??= (async () => {
      this.releasedAt = performance.now()
      if (brakes.get(this.handle) === this) brakes.delete(this.handle)
      this.gone.abort()
      if (await this.limiting) await limitScratch(this.handle, 0)
    })())
  }
}
const brakes = new Map<string, Brake>()

/** Someone waits for this box, whose RAM is being written: at full speed from now on, whichever step it is at. No other pause goes faster for it. */
export async function hasten(handle: string) {
  const brake = brakes.get(handle)
  if (!brake) return
  mark("pause let go")
  await brake.release()
}

/** As after a restart of the daemon (a test's). */
export const resetBrakes = () => brakes.clear()

/**
 * A command that copies a file, held to `rate` MB/s: stopped (SIGSTOP) and let go again by what it has written
 * (`wchar` of its `/proc/<pid>/io`), since neither `snapshot-editor` nor `cp` takes a rate and `io.max` does not see what
 * goes to ZFS. Nothing more on the host for it: `setpriv` is of util-linux, as `mount` is. It is what kills the command
 * with this daemon: stopped and with no one to let it go, it would hold the memory dataset for good.
 * `signal`, aborted: it goes on at full speed.
 */
export async function runPaced(cmd: string, args: string[], rate: number, timeoutMs: number, signal?: AbortSignal): Promise<void> {
  if (!rate || signal?.aborted) return void (await run(cmd, args, { timeoutMs }))
  if (!(await ok(run("setpriv", ["--pdeathsig", "KILL", "true"])))) {
    warnOnce("the second step of a pause is not limited: no `setpriv --pdeathsig` on this machine")
    return void (await run(cmd, args, { timeoutMs }))
  }
  await step("paced", { "process.executable.name": cmd.split("/").pop()!, "vmm.write_mb_s": rate }, () =>
    new Promise<void>((resolve, reject) => {
      // SIGKILL: a command that is stopped takes no other.
      const child = execFile("setpriv", ["--pdeathsig", "KILL", cmd, ...args], { timeout: timeoutMs, killSignal: "SIGKILL" }, (err, _out, stderr) => {
        over = true
        if (err) reject(new SandboxError(`${cmd} ${args.join(" ")}: ${(stderr || err.message).trim().slice(-2000)}`))
        else resolve()
      })
      let over = false
      if (child.pid) void pace(child.pid, rate, () => over || !!signal?.aborted, signal).catch(() => {}).finally(() => over || send(child.pid!, "SIGCONT"))
    }),
  )
}

const send = (pid: number, s: "SIGSTOP" | "SIGCONT") => {
  try {
    return process.kill(pid, s)
  } catch {
    return false
  }
}
/** Bytes `pid` has written, as its calls that returned say. */
const wroteOf = (pid: number) => Number(/^wchar: (\d+)$/m.exec(readFileSync(`/proc/${pid}/io`, "utf8"))?.[1] ?? 0)
const isStopped = (pid: number) => /^State:\s+[Tt]/m.test(readFileSync(`/proc/${pid}/status`, "utf8"))

/** How long it runs between two looks, and how much lateness it may make up for: a disk that was slow is not then hit all at once. */
const RUN_MS = 20
const CATCH_UP_MS = 500

async function pace(pid: number, rate: number, over: () => boolean, signal?: AbortSignal) {
  let seen = wroteOf(pid)
  let next = performance.now()
  while (!over()) {
    await sleep(RUN_MS)
    if (over() || !send(pid, "SIGSTOP")) return
    // One call may copy gigabytes: only once it is stopped has it returned, and its bytes been counted.
    for (let i = 0; i < 200 && !over() && !isStopped(pid); i++) await sleep(2)
    if (over()) return
    const wrote = wroteOf(pid)
    next = Math.max(next, performance.now() - CATCH_UP_MS) + ((wrote - seen) / (rate * MB)) * 1000
    seen = wrote
    const wait = next - performance.now()
    if (wait > 0) await sleep(wait, undefined, { signal })
    send(pid, "SIGCONT")
  }
}
