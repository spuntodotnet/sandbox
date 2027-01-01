import { builderOf } from "./builds"
import { PANIC_ANSWER_MS, PANIC_DRY_RUN, PANIC_FIRST_POOL_FREE_PCT, PANIC_FIRST_RESUME_PCT, PANIC_IDLE_SEC, PANIC_MIN_PAUSE_SEC, PANIC_POOL_FREE_PCT, PANIC_RESUME_PCT, PANIC_WATCH_SEC, POOL_ALERT_PCT } from "./config"
import { reg, save, type Build, type Vm } from "./registry"
import { isWaiting } from "./pause-queue"
import { fc, unitActive } from "./vmm"
import { poolFree, poolReserve, poolSize } from "./zfs"

// ── Pool panic ──────────────────────────────────────────────────────────────
// A full pool fails the guests' writes with I/O errors, and their ext4 comes out corrupted (2026-12-13,
// 23:01 UTC). Last resort, under PANIC_POOL_FREE_PCT of the pool free: the running boxes are *paused*
// (Firecracker `PATCH /vm`: RAM and disks kept, nothing written any more), and resumed once the pool is
// back above `resumeAbove` and the pause has lasted PANIC_MIN_PAUSE_SEC. The pruning keeps running meanwhile
// (it is the daemon's, not a box's). A pause is in the registry (`frozenAt`): a restart of the daemon resumes it.
//
// With SPUNTO_FC_PANIC_FIRST_POOL_FREE_PCT, two tiers: what can wait (sandboxes, jobs, builds, tests) is paused at that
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
type State = "Paused" | "Resumed"
/** Boxes the last looks could not pause, or resume: tried again at each one, said once. */
const missed: Record<State, Set<string>> = { Paused: new Set<string>(), Resumed: new Set<string>() }
export const resetPanicLog = () => (lastSaid.clear(), missed.Paused.clear(), missed.Resumed.clear())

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
const FIRST_KINDS = ["job", "build", "test", "sandbox"]
export const tierOf = (vm: Pick<Vm, "labels">): "first" | "second" => (FIRST_KINDS.includes(vm.labels?.["cloud.kind"] ?? "") ? "first" : "second")

/** It writes to its disks: `running`, or waiting for its turn to be paused (`inTurn`), which can take minutes. */
const runs = ({ handle, rec }: Target) => rec.state === "running" || (rec.state === "stopping" && isWaiting(handle))

/** Everything that may be paused or is; a builder only is with two tiers, or if it was paused before the setting went. */
function targets(two: boolean): Target[] {
  const vms = Object.values(reg().vms).map((vm) => ({ handle: vm.handle, rec: vm, first: two && tierOf(vm) === "first" }))
  const builders = Object.values(reg().builds).filter((b) => two || b.frozenAt).map((b) => ({ handle: builderOf(b.ref), rec: b, first: two }))
  return [...vms, ...builders]
}

// ── With the snapshots ──────────────────────────────────────────────────────
// A snapshot pauses its box too, and resumes it. The two must not undo each other: a box the panic holds stays
// paused after its snapshot, and one the panic lets go of stays paused until its snapshot is taken.

/**
 * What the panic asks of a VMM and has no answer to yet, by handle: `frozenAt` says it only once answered. It can
 * outlast the look that asked (PANIC_ANSWER_MS), up to `fc`'s own timeout; nothing else is asked of that box meanwhile.
 * Never rejects.
 */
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
/**
 * `fn` on every box, PANIC_LANES at a time: each lane takes the next one, so a VMM that does not answer holds up its
 * lane only, for PANIC_ANSWER_MS at most (`ask`). Those that did not answer the last time come last.
 */
async function eachBox(vms: Target[], state: State, fn: (vm: Target) => Promise<void>) {
  const left = [...vms].sort((a, b) => Number(missed[state].has(a.handle)) - Number(missed[state].has(b.handle)))
  const lane = async () => {
    for (let vm = left.shift(); vm; vm = left.shift()) await fn(vm)
  }
  await Promise.all(Array.from({ length: Math.min(PANIC_LANES, vms.length) }, lane))
}

/** Who, for the journal: a box's handle and its name, a builder's handle (the build's ref is in it). */
const names = (boxes: Target[]) => boxes.map(({ handle, rec }) => ("name" in rec ? `${handle} (${rec.name})` : handle)).join(", ")

const why = (err: unknown) => (err instanceof Error ? err.message : String(err))

/** `pending`: no answer yet, still asked. `failed`: refused, or not to be asked; the next look tries again. */
type Answer = "done" | "failed" | "pending"

/**
 * A pause or a resume by the panic, waited for `waitMs` at most: a VMM that does not answer must not keep the look from
 * the other boxes, nor from the next look. The request goes on without it, and `frozenAt` is written whenever it is
 * answered: the registry says what the VMM did, and a later look resumes a box paused late.
 * `frozenAt` is the time of the look that asked. A failure is said once per box, until it goes through.
 */
async function ask(target: Target, state: State, frozenAt: string | undefined, waitMs: number): Promise<Answer> {
  const { handle, rec } = target
  const t0 = performance.now()
  let late = false
  const miss = (what?: string) => {
    if (what && !missed[state].has(handle)) console.warn(`[firecracker] POOL PANIC: ${handle} not ${state.toLowerCase()} (${what})`)
    missed[state].add(handle)
  }
  const send = async (): Promise<Answer> => {
    try {
      // Stopping or gone since the look began: a pause would hold up its shutdown.
      if (state === "Paused" && (!(await unitActive(handle)) || !runs(target))) return miss(), "failed"
      await fc(handle, "PATCH", "/vm", { state })
      rec.frozenAt = frozenAt
      save()
      missed[state].delete(handle)
      if (late) console.warn(`[firecracker] POOL PANIC: ${handle} ${state.toLowerCase()} late, after ${((performance.now() - t0) / 1000).toFixed(1)} s`)
      return "done"
    } catch (err) {
      miss(`${why(err)}; retried at the next look`)
      return "failed"
    }
  }
  const answer = send().finally(() => asking.delete(handle))
  asking.set(handle, answer)
  let timer: NodeJS.Timeout | undefined
  const waited = new Promise<Answer>((r) => (timer = setTimeout(r, waitMs, "pending")))
  const got = await Promise.race([answer, waited]).finally(() => clearTimeout(timer))
  if (got === "pending") {
    late = true
    miss(`no answer in ${waitMs / 1000} s; still asked`)
  }
  return got
}

async function pause(boxes: Target[], now: number, waitMs: number): Promise<string[]> {
  const done: string[] = []
  await eachBox(boxes, "Paused", async (box) => {
    if ((await ask(box, "Paused", new Date(now).toISOString(), waitMs)) === "done") done.push(box.handle)
  })
  return done
}

/** `slow`: one not known to be stuck has not answered yet, and may still. */
async function resume(boxes: Target[], waitMs: number): Promise<{ done: string[]; slow: boolean }> {
  const done: string[] = []
  let slow = false
  await eachBox(boxes, "Resumed", async (box) => {
    const { handle, rec } = box
    if (!runs(box) || asking.has(handle)) return
    // Under a snapshot: it is the one that resumes it, once taken (`whilePaused`).
    if (held.has(handle)) return (rec.frozenAt = undefined), save(), void done.push(handle)
    const known = missed.Resumed.has(handle)
    const got = await ask(box, "Resumed", undefined, waitMs)
    if (got === "done") done.push(handle)
    if (got === "pending" && !known) slow = true
  })
  return { done, slow }
}

/**
 * One look at the pool; returns what it did: `paused` / `resumed` handles (or `wouldPause` in a dry run). A box that
 * answers after `waitMs` is in neither.
 */
export async function poolPanic(now = Date.now(), waitMs = PANIC_ANSWER_MS) {
  const out = { paused: [] as string[], resumed: [] as string[], wouldPause: [] as string[] }
  if (!PANIC_POOL_FREE_PCT) return out
  const firstPct = panicFirstPct()
  const all = targets(firstPct !== undefined)
  for (const t of all) if (t.rec.frozenAt && !runs(t)) (t.rec.frozenAt = undefined), save()
  const [free, size] = [await poolFree(), await poolSize()]
  // 0 free is a full pool, the very worst; undefined is not known.
  if (free === undefined || !size) return out
  const share = (pct: number) => (size * pct) / 100
  const left = `${gb(free)} GB free (${((free / size) * 100).toFixed(1)} %)`

  // Every look, boxes paused already or not: the second tier comes after the first, a pause that failed is tried
  // again, and a box started, resumed or made since the last look is caught. Each keeps the time of its own pause.
  const under = (t: Target) => free < share(t.first ? firstPct! : PANIC_POOL_FREE_PCT)
  // What can wait first, when both are due.
  const due = all.filter((t) => runs(t) && !t.rec.frozenAt && under(t)).sort((a, b) => Number(b.first) - Number(a.first))
  for (const h of missed.Paused) if (!due.some((t) => t.handle === h)) missed.Paused.delete(h)
  for (const h of missed.Resumed) if (!all.some((t) => t.handle === h && t.rec.frozenAt)) missed.Resumed.delete(h)
  // Asked by an earlier look and not answered yet: never a second request on top.
  const toPause = due.filter((t) => !asking.has(t.handle))
  if (PANIC_DRY_RUN()) {
    out.wouldPause = due.map((t) => t.handle)
    for (const first of [true, false]) {
      const tier = due.filter((t) => t.first === first)
      if (tier.length) say(`dry-${first}`, `[firecracker] POOL PANIC (dry run): ${left}, would pause ${tier.length} box(es)${firstPct === undefined ? "" : first ? " of the first tier" : " of the second tier"}: ${names(tier)}`)
    }
  } else if (toPause.length) {
    const count = firstPct === undefined ? "" : ` (${toPause.filter((t) => t.first).length} of the first tier, ${toPause.filter((t) => !t.first).length} of the second)`
    // Not a line every PANIC_WATCH_SEC for one that cannot be paused.
    if (toPause.some((t) => !missed.Paused.has(t.handle))) console.warn(`[firecracker] POOL PANIC: ${left}, pausing ${toPause.length} box(es)${count}: ${names(toPause)}`)
    out.paused = await pause(toPause, now, waitMs)
  }

  // The second tier, then the first — at a later look than the one that resumed the second: what those boxes
  // write again is seen before more are let go. One whose resume fails, or gets
  // no answer, does not keep the first paused for good: a first silence is given one look, no more.
  const secondAbove = await resumeAbove(size)
  for (const first of [false, true]) {
    const frozen = all.filter((t) => t.first === first && t.rec.frozenAt)
    if (!frozen.length) continue
    const above = first ? Math.max(secondAbove, await firstResumeAbove(size, firstPct!)) : secondAbove
    const ready = free > above ? frozen.filter((t) => now - Date.parse(t.rec.frozenAt!) >= PANIC_MIN_PAUSE_SEC * 1000) : []
    const { done, slow } = await resume(ready, waitMs)
    out.resumed.push(...done)
    if (done.length) console.warn(`[firecracker] POOL PANIC over${firstPct === undefined ? "" : first ? " for the first tier" : " for the second tier"}: ${gb(free)} GB free, resumed ${names(ready.filter((t) => done.includes(t.handle)))}`)
    if (ready.length < frozen.length) say(`paused-${first}`, `[firecracker] POOL PANIC: ${frozen.length - ready.length} box(es) still paused, ${gb(free)} GB free (resume above ${gb(above)} GB, after ${PANIC_MIN_PAUSE_SEC} s)`)
    if (done.length || slow || ready.length < frozen.length) break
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
  return free !== undefined && size && free < (size * near) / 100 ? PANIC_WATCH_SEC() : PANIC_IDLE_SEC
}

let watch: { timer?: NodeJS.Timeout } | null = null
/**
 * Looks at the pool for as long as the daemon lives. 30 s between two looks is long when a pool is filling
 * up: the disks are sparse, and the writes that find it full are lost. Each look is armed once the one before is over — pausing every
 * box can outlast the interval, though none is waited for longer than PANIC_ANSWER_MS — and one that fails keeps the pace
 * it had. The first comes soon: a daemon may start on a pool already low. One watch per process, however many times it is asked for.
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
