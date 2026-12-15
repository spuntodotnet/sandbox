import { PANIC_DRY_RUN, PANIC_MIN_PAUSE_SEC, PANIC_POOL_FREE_PCT } from "./config"
import { reg, save } from "./registry"
import { fc, unitActive } from "./vmm"
import { poolFree, poolReserve, poolSize } from "./zfs"

// ── Pool panic ──────────────────────────────────────────────────────────────
// A full pool fails the guests' writes with I/O errors, and their ext4 comes out corrupted (2026-12-13,
// 23:01 UTC). Last resort, under PANIC_POOL_FREE_PCT of the pool free: the running boxes are *paused*
// (Firecracker `PATCH /vm`: RAM and disks kept, nothing written any more), and resumed once the pool is
// back above its reserve and the pause has lasted PANIC_MIN_PAUSE_SEC. The pruning keeps running meanwhile
// (it is the daemon's, not a box's). A pause is in the registry (`frozenAt`): a restart of the daemon resumes it.

const gb = (n: number) => (n / 1024 ** 3).toFixed(1)
let lastSaid = 0
const say = (msg: string) => {
  if (Date.now() - lastSaid < 5 * 60_000) return
  lastSaid = Date.now()
  console.warn(msg)
}
export const resetPanicLog = () => void (lastSaid = 0)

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
    const reserve = await poolReserve()
    const since = Math.min(...frozen.map((v) => Date.parse(v.frozenAt!)))
    if (free <= reserve || now - since < PANIC_MIN_PAUSE_SEC * 1000) {
      say(`[firecracker] POOL PANIC: ${frozen.length} box(es) still paused, ${gb(free)} GB free (resume above ${gb(reserve)} GB, after ${PANIC_MIN_PAUSE_SEC} s)`)
      return out
    }
    for (const vm of frozen) {
      try {
        await fc(vm.handle, "PATCH", "/vm", { state: "Resumed" })
        vm.frozenAt = undefined
        save()
        out.resumed.push(vm.handle)
      } catch (err) {
        console.warn(`[firecracker] POOL PANIC: ${vm.handle} not resumed (${err instanceof Error ? err.message : String(err)}), retried at the next look`)
      }
    }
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
  console.warn(`[firecracker] POOL PANIC: ${gb(free)} GB free (${((free / size) * 100).toFixed(1)} %), pausing ${running.length} box(es)`)
  for (const vm of running) {
    try {
      if (!(await unitActive(vm.handle))) continue
      await fc(vm.handle, "PATCH", "/vm", { state: "Paused" })
      vm.frozenAt = new Date(now).toISOString()
      save()
      out.paused.push(vm.handle)
    } catch (err) {
      console.warn(`[firecracker] POOL PANIC: ${vm.handle} not paused (${err instanceof Error ? err.message : String(err)})`)
    }
  }
  return out
}
