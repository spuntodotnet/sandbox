import { PANIC_DRY_RUN, PANIC_IDLE_SEC, PANIC_MIN_PAUSE_SEC, PANIC_POOL_FREE_PCT, PANIC_RESUME_PCT, PANIC_WATCH_SEC, POOL_ALERT_PCT } from "./config"
import { reg, save, type Vm } from "./registry"
import { fc, unitActive } from "./vmm"
import { poolFree, poolReserve, poolSize } from "./zfs"

// ── Pool panic ──────────────────────────────────────────────────────────────
// A full pool fails the guests' writes with I/O errors, and their ext4 comes out corrupted (2026-12-13,
// 23:01 UTC). Last resort, under PANIC_POOL_FREE_PCT of the pool free: the running boxes are *paused*
// (Firecracker `PATCH /vm`: RAM and disks kept, nothing written any more), and resumed once the pool is
// back above `resumeAbove` and the pause has lasted PANIC_MIN_PAUSE_SEC. The pruning keeps running meanwhile
// (it is the daemon's, not a box's). A pause is in the registry (`frozenAt`): a restart of the daemon resumes it.

const gb = (n: number) => (n / 1024 ** 3).toFixed(1)
let lastSaid = 0
const say = (msg: string) => {
  if (Date.now() - lastSaid < 5 * 60_000) return
  lastSaid = Date.now()
  console.warn(msg)
}
export const resetPanicLog = () => void (lastSaid = 0)

const warnedResume = new Set<string>()
/**
 * `SPUNTO_FC_PANIC_RESUME_PCT`, always above the panic's own threshold (a resume at or under it would pause
 * again at the next look): a point above it at least. Undefined — unset, or not a share of a pool — is the
 * reserve: a value no pool ever reaches would leave the boxes paused for good.
 */
export function panicResumePct(raw = PANIC_RESUME_PCT(), panic = PANIC_POOL_FREE_PCT): number | undefined {
  if (!raw) return undefined
  const n = Number(raw)
  const pct = n >= 0 && n < 100 ? (n > panic ? n : panic + 1) : undefined
  if (pct !== n && !warnedResume.has(raw)) {
    warnedResume.add(raw)
    console.warn(`[firecracker] SPUNTO_FC_PANIC_RESUME_PCT=${raw}: ${pct === undefined ? "not a share of the pool, using the reserve" : `not above the panic (${panic} %), using ${pct} %`}`)
  }
  return pct
}
const resumeAbove = async (size: number) => {
  const pct = panicResumePct()
  return pct === undefined ? poolReserve() : (size * pct) / 100
}

// A box writes until its own pause: one after the other, the last of 70 would still write tens of seconds into the panic.
const PANIC_LANES = 16
/** `fn` on every box, PANIC_LANES at a time: each lane takes the next one, so a VMM that does not answer holds up its lane only. */
async function eachBox(vms: Vm[], fn: (vm: Vm) => Promise<void>) {
  const left = [...vms]
  const lane = async () => {
    for (let vm = left.shift(); vm; vm = left.shift()) await fn(vm)
  }
  await Promise.all(Array.from({ length: Math.min(PANIC_LANES, vms.length) }, lane))
}

/** One look at the pool; returns what it did: `paused` / `resumed` handles (or `wouldPause` in a dry run). */
export async function poolPanic(now = Date.now()) {
  const out = { paused: [] as string[], resumed: [] as string[], wouldPause: [] as string[] }
  if (!PANIC_POOL_FREE_PCT) return out
  const vms = Object.values(reg().vms)
  for (const vm of vms) if (vm.frozenAt && vm.state !== "running") (vm.frozenAt = undefined), save()
  const frozen = vms.filter((v) => v.frozenAt)
  const [free, size] = [await poolFree(), await poolSize()]
  if (!free || !size) return out

  if (frozen.length) {
    const above = await resumeAbove(size)
    const since = Math.min(...frozen.map((v) => Date.parse(v.frozenAt!)))
    if (free <= above || now - since < PANIC_MIN_PAUSE_SEC * 1000) {
      say(`[firecracker] POOL PANIC: ${frozen.length} box(es) still paused, ${gb(free)} GB free (resume above ${gb(above)} GB, after ${PANIC_MIN_PAUSE_SEC} s)`)
      return out
    }
    await eachBox(frozen, async (vm) => {
      try {
        await fc(vm.handle, "PATCH", "/vm", { state: "Resumed" })
        vm.frozenAt = undefined
        save()
        out.resumed.push(vm.handle)
      } catch (err) {
        console.warn(`[firecracker] POOL PANIC: ${vm.handle} not resumed (${err instanceof Error ? err.message : String(err)}), retried at the next look`)
      }
    })
    console.warn(`[firecracker] POOL PANIC over: ${gb(free)} GB free, resumed ${out.resumed.join(", ")}`)
    return out
  }

  if (free >= (size * PANIC_POOL_FREE_PCT) / 100) return out
  const running = vms.filter((v) => v.state === "running")
  if (PANIC_DRY_RUN()) {
    out.wouldPause = running.map((v) => v.handle)
    say(`[firecracker] POOL PANIC (dry run): ${gb(free)} GB free (${((free / size) * 100).toFixed(1)} %), would pause ${out.wouldPause.length} box(es): ${out.wouldPause.join(", ")}`)
    return out
  }
  if (!running.length) return out // nothing to pause: not a line every PANIC_WATCH_SEC
  console.warn(`[firecracker] POOL PANIC: ${gb(free)} GB free (${((free / size) * 100).toFixed(1)} %), pausing ${running.length} box(es)`)
  await eachBox(running, async (vm) => {
    try {
      if (!(await unitActive(vm.handle))) return
      await fc(vm.handle, "PATCH", "/vm", { state: "Paused" })
      vm.frozenAt = new Date(now).toISOString()
      save()
      out.paused.push(vm.handle)
    } catch (err) {
      console.warn(`[firecracker] POOL PANIC: ${vm.handle} not paused (${err instanceof Error ? err.message : String(err)})`)
    }
  })
  return out
}

/** Seconds until the next look: close when the pool is under its alert or boxes are paused, far otherwise. */
export async function nextLookSec() {
  if (!PANIC_POOL_FREE_PCT) return PANIC_IDLE_SEC
  if (Object.values(reg().vms).some((v) => v.frozenAt)) return PANIC_WATCH_SEC()
  const [free, size] = [await poolFree(), await poolSize()]
  return free && size && free < (size * POOL_ALERT_PCT) / 100 ? PANIC_WATCH_SEC() : PANIC_IDLE_SEC
}

let watch: { timer?: NodeJS.Timeout } | null = null
/**
 * Looks at the pool for as long as the daemon lives. 30 s between two looks is long when a pool is filling
 * up: the disks are sparse, and the writes that find it full are lost. Each look is armed once the one before is over — pausing every
 * box can outlast the interval — and one that fails keeps the pace it had. The first comes soon: a daemon may
 * start on a pool already low. One watch per process, however many times it is asked for.
 */
export function watchPool(look: () => Promise<unknown> = poolPanic) {
  if (watch) return
  const mine: { timer?: NodeJS.Timeout } = (watch = {})
  panicResumePct() // a wrong value is said at the start, not in the middle of a panic
  let sec = PANIC_WATCH_SEC()
  const arm = () => {
    if (watch !== mine) return
    mine.timer = setTimeout(async () => {
      try {
        await look()
        sec = await nextLookSec()
      } catch (e) {
        console.warn(`[firecracker] poolPanic: ${e instanceof Error ? e.message : String(e)}`)
      }
      arm()
    }, sec * 1000)
    mine.timer.unref()
  }
  arm()
}
export function stopPoolWatch() {
  clearTimeout(watch?.timer)
  watch = null
}
