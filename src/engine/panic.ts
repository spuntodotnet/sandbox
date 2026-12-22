import { builderOf } from "./builds"
import { PANIC_DRY_RUN, PANIC_FIRST_POOL_FREE_PCT, PANIC_FIRST_RESUME_PCT, PANIC_IDLE_SEC, PANIC_MIN_PAUSE_SEC, PANIC_POOL_FREE_PCT, PANIC_RESUME_PCT, PANIC_WATCH_SEC, POOL_ALERT_PCT } from "./config"
import { reg, save, type Build, type Vm } from "./registry"
import { fc, unitActive } from "./vmm"
import { poolFree, poolReserve, poolSize } from "./zfs"

// ── Pool panic ──────────────────────────────────────────────────────────────
// A full pool fails the guests' writes with I/O errors, and their ext4 comes out corrupted (2026-12-13,
// 23:01 UTC). Last resort, under PANIC_POOL_FREE_PCT of the pool free: the running boxes are *paused*
// (Firecracker `PATCH /vm`: RAM and disks kept, nothing written any more), and resumed once the pool is
// back above `resumeAbove` and the pause has lasted PANIC_MIN_PAUSE_SEC. The pruning keeps running meanwhile
// (it is the daemon's, not a box's). A pause is in the registry (`frozenAt`): a restart of the daemon resumes it.
//
// With SPUNTO_FC_PANIC_FIRST_POOL_FREE_PCT, two tiers: what can wait (sandboxes, jobs, builds) is paused at that
// threshold, the rest (services, databases, whatever is not known to be able to wait) at the panic only. Back in the
// other order: the second tier first, then the first once a later look finds the room still there.

const gb = (n: number) => (n / 1024 ** 3).toFixed(1)
const lastSaid = new Map<string, number>()
/** At most once every 5 min per `key`: what one tier says must not silence the other. */
const say = (key: string, msg: string) => {
  if (Date.now() - (lastSaid.get(key) ?? 0) < 5 * 60_000) return
  lastSaid.set(key, Date.now())
  console.warn(msg)
}
/** Boxes the last look could not pause: tried again at each one, said once. */
const missed = new Set<string>()
export const resetPanicLog = () => (lastSaid.clear(), missed.clear())

const warned = new Set<string>()
const warnOnce = (msg: string) => {
  if (warned.has(msg)) return
  warned.add(msg)
  console.warn(`[firecracker] ${msg}`)
}
/** A resume threshold, always above the one that pauses (at or under it, the next look would pause again): a point above it at least. */
function resumePct(name: string, raw: string, floor: number, what: string): number | undefined {
  if (!raw) return undefined
  const n = Number(raw)
  const pct = n >= 0 && n < 100 ? (n > floor ? n : floor + 1) : undefined
  if (pct !== n) warnOnce(`${name}=${raw}: ${pct === undefined ? "not a share of the pool, using the reserve" : `not above ${what} (${floor} %), using ${pct} %`}`)
  return pct
}
/**
 * `SPUNTO_FC_PANIC_RESUME_PCT`, always above the panic's own threshold. Undefined — unset, or not a share of a
 * pool — is the reserve: a value no pool ever reaches would leave the boxes paused for good.
 */
export const panicResumePct = (raw = PANIC_RESUME_PCT(), panic = PANIC_POOL_FREE_PCT) => resumePct("SPUNTO_FC_PANIC_RESUME_PCT", raw, panic, "the panic")
export const panicFirstResumePct = (first: number, raw = PANIC_FIRST_RESUME_PCT()) => resumePct("SPUNTO_FC_PANIC_FIRST_RESUME_PCT", raw, first, "the first tier's threshold")
/**
 * `SPUNTO_FC_PANIC_FIRST_POOL_FREE_PCT`. Undefined is one tier, as without it: unset, or a value that makes no first
 * tier (not a share of a pool, at or under the panic) — said, never guessed: another threshold would pause boxes
 * nobody asked to pause that early. Under 99: its resume is a point above.
 */
export function panicFirstPct(raw = PANIC_FIRST_POOL_FREE_PCT(), panic = PANIC_POOL_FREE_PCT): number | undefined {
  if (!raw) return undefined
  const n = Number(raw)
  if (panic && n > panic && n < 99) return n
  const why = !panic ? "the pool panic is off" : n >= 0 && n <= panic ? `not above the panic (${panic} %)` : "not a share of the pool"
  warnOnce(`SPUNTO_FC_PANIC_FIRST_POOL_FREE_PCT=${raw}: ${why}, ${panic ? "every box is paused at the panic" : "no box is ever paused"}`)
  return undefined
}

/** What the panic pauses: a box, or the builder of a build — its microVM's handle, and the record its `frozenAt` is in. */
type Target = { handle: string; rec: Vm | Build; first: boolean }

/** The kinds that can wait. A box without the label, or of a kind not known here, is taken for one that cannot. */
const FIRST_KINDS = ["job", "build", "sandbox"]
export const tierOf = (vm: Pick<Vm, "labels">): "first" | "second" => (FIRST_KINDS.includes(vm.labels?.["cloud.kind"] ?? "") ? "first" : "second")

/** Everything that may be paused or is; a builder only is with two tiers, or if it was paused before the setting went. */
function targets(two: boolean): Target[] {
  const vms = Object.values(reg().vms).map((vm) => ({ handle: vm.handle, rec: vm, first: two && tierOf(vm) === "first" }))
  const builders = Object.values(reg().builds).filter((b) => two || b.frozenAt).map((b) => ({ handle: builderOf(b.ref), rec: b, first: two }))
  return [...vms, ...builders]
}

// ── With the snapshots ──────────────────────────────────────────────────────
// A snapshot pauses its box too, and resumes it. The two must not undo each other: a box the panic holds stays
// paused after its snapshot, and one the panic lets go of stays paused until its snapshot is taken.

/** What the panic asks of a VMM and has no answer to yet, by handle: `frozenAt` says it only once answered. */
const asking = new Map<string, Promise<unknown>>()
/** Boxes a snapshot holds paused. */
const held = new Set<string>()

/** `fn` with the box paused, resumed after — unless the panic holds it, or took it meanwhile. */
export async function whilePaused(vm: Vm, fn: () => Promise<void>) {
  await asking.get(vm.handle)
  held.add(vm.handle)
  try {
    await fc(vm.handle, "PATCH", "/vm", { state: "Paused" })
    try {
      await fn()
    } finally {
      await asking.get(vm.handle)
      // Let go of before the call: from here on a look sends its own, after this one.
      held.delete(vm.handle)
      if (!vm.frozenAt) await fc(vm.handle, "PATCH", "/vm", { state: "Resumed" })
    }
  } finally {
    held.delete(vm.handle)
  }
}

/** The first tier's: the reserve too when unset, but never where it would be paused again at the next look. */
const firstResumeAbove = async (size: number, first: number) => {
  const pct = panicFirstResumePct(first)
  return pct === undefined ? Math.max(await poolReserve(), (size * (first + 1)) / 100) : (size * pct) / 100
}
const resumeAbove = async (size: number) => {
  const pct = panicResumePct()
  return pct === undefined ? poolReserve() : (size * pct) / 100
}

// A box writes until its own pause: one after the other, the last of 70 would still write tens of seconds into the panic.
const PANIC_LANES = 16
/** `fn` on every box, PANIC_LANES at a time: each lane takes the next one, so a VMM that does not answer holds up its lane only. */
async function eachBox(vms: Target[], fn: (vm: Target) => Promise<void>) {
  const left = [...vms]
  const lane = async () => {
    for (let vm = left.shift(); vm; vm = left.shift()) await fn(vm)
  }
  await Promise.all(Array.from({ length: Math.min(PANIC_LANES, vms.length) }, lane))
}

/** A pause or a resume by the panic, `frozenAt` written once it is answered. */
async function ask({ handle, rec }: Target, state: "Paused" | "Resumed", frozenAt: string | undefined) {
  const asked = fc(handle, "PATCH", "/vm", { state }).then(() => {
    rec.frozenAt = frozenAt
    save()
  })
  asking.set(handle, asked.catch(() => {}))
  await asked.finally(() => asking.delete(handle))
}

const why = (err: unknown) => (err instanceof Error ? err.message : String(err))

async function pause(boxes: Target[], now: number): Promise<string[]> {
  const done: string[] = []
  await eachBox(boxes, async (box) => {
    const { handle, rec } = box
    try {
      // Stopping or gone since the look began: a pause would hold up its shutdown.
      if (!(await unitActive(handle)) || rec.state !== "running") return void missed.add(handle)
      await ask(box, "Paused", new Date(now).toISOString())
      missed.delete(handle)
      done.push(handle)
    } catch (err) {
      if (!missed.has(handle)) console.warn(`[firecracker] POOL PANIC: ${handle} not paused (${why(err)}), retried at the next look`)
      missed.add(handle)
    }
  })
  return done
}

async function resume(boxes: Target[]): Promise<string[]> {
  const done: string[] = []
  await eachBox(boxes, async (box) => {
    const { handle, rec } = box
    if (rec.state !== "running") return
    try {
      // Under a snapshot: it is the one that resumes it, once taken (`whilePaused`).
      if (held.has(handle)) (rec.frozenAt = undefined), save()
      else await ask(box, "Resumed", undefined)
      done.push(handle)
    } catch (err) {
      console.warn(`[firecracker] POOL PANIC: ${handle} not resumed (${why(err)}), retried at the next look`)
    }
  })
  return done
}

/** One look at the pool; returns what it did: `paused` / `resumed` handles (or `wouldPause` in a dry run). */
export async function poolPanic(now = Date.now()) {
  const out = { paused: [] as string[], resumed: [] as string[], wouldPause: [] as string[] }
  if (!PANIC_POOL_FREE_PCT) return out
  const firstPct = panicFirstPct()
  const all = targets(firstPct !== undefined)
  for (const { rec } of all) if (rec.frozenAt && rec.state !== "running") (rec.frozenAt = undefined), save()
  const [free, size] = [await poolFree(), await poolSize()]
  if (!free || !size) return out
  const share = (pct: number) => (size * pct) / 100
  const left = `${gb(free)} GB free (${((free / size) * 100).toFixed(1)} %)`

  // Every look, boxes paused already or not: the second tier comes after the first, a pause that failed is tried
  // again, and a box started, resumed or made since the last look is caught. Each keeps the time of its own pause.
  const under = (t: Target) => free < share(t.first ? firstPct! : PANIC_POOL_FREE_PCT)
  // What can wait first, when both are due.
  const due = all.filter((t) => t.rec.state === "running" && !t.rec.frozenAt && under(t)).sort((a, b) => Number(b.first) - Number(a.first))
  for (const h of missed) if (!due.some((t) => t.handle === h)) missed.delete(h)
  if (PANIC_DRY_RUN()) {
    out.wouldPause = due.map((t) => t.handle)
    for (const first of [true, false]) {
      const tier = due.filter((t) => t.first === first)
      if (tier.length) say(`dry-${first}`, `[firecracker] POOL PANIC (dry run): ${left}, would pause ${tier.length} box(es)${firstPct === undefined ? "" : first ? " of the first tier" : " of the second tier"}: ${tier.map((t) => t.handle).join(", ")}`)
    }
  } else if (due.length) {
    const count = firstPct === undefined ? "" : ` (${due.filter((t) => t.first).length} of the first tier, ${due.filter((t) => !t.first).length} of the second)`
    // Not a line every PANIC_WATCH_SEC for one that cannot be paused.
    if (due.some((t) => !missed.has(t.handle))) console.warn(`[firecracker] POOL PANIC: ${left}, pausing ${due.length} box(es)${count}`)
    out.paused = await pause(due, now)
  }

  // The second tier, then the first — at a later look than the one that resumed the second: what those boxes
  // write again is seen before more are let go. One whose resume fails does not keep the first paused for good.
  const secondAbove = await resumeAbove(size)
  for (const first of [false, true]) {
    const frozen = all.filter((t) => t.first === first && t.rec.frozenAt)
    if (!frozen.length) continue
    const above = first ? Math.max(secondAbove, await firstResumeAbove(size, firstPct!)) : secondAbove
    const ready = free > above ? frozen.filter((t) => now - Date.parse(t.rec.frozenAt!) >= PANIC_MIN_PAUSE_SEC * 1000) : []
    const done = await resume(ready)
    out.resumed.push(...done)
    if (done.length) console.warn(`[firecracker] POOL PANIC over${firstPct === undefined ? "" : first ? " for the first tier" : " for the second tier"}: ${gb(free)} GB free, resumed ${done.join(", ")}`)
    if (ready.length < frozen.length) say(`paused-${first}`, `[firecracker] POOL PANIC: ${frozen.length - ready.length} box(es) still paused, ${gb(free)} GB free (resume above ${gb(above)} GB, after ${PANIC_MIN_PAUSE_SEC} s)`)
    if (done.length || ready.length < frozen.length) break
  }
  return out
}

/** Seconds until the next look: close when the pool is under its alert (or near the first tier) or boxes are paused, far otherwise. */
export async function nextLookSec() {
  if (!PANIC_POOL_FREE_PCT) return PANIC_IDLE_SEC
  if ([...Object.values(reg().vms), ...Object.values(reg().builds)].some((v) => v.frozenAt)) return PANIC_WATCH_SEC()
  const [free, size] = [await poolFree(), await poolSize()]
  // A first tier set above the alert is looked at closely before it is reached.
  const near = Math.max(POOL_ALERT_PCT, (panicFirstPct() ?? 0) + 1)
  return free && size && free < (size * near) / 100 ? PANIC_WATCH_SEC() : PANIC_IDLE_SEC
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
  // A wrong value is said at the start, not in the middle of a panic.
  panicResumePct()
  const first = panicFirstPct()
  if (first !== undefined) panicFirstResumePct(first)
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
