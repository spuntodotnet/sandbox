import { readFileSync } from "node:fs"
import { SandboxError } from "./types"
import { CGROUP_ROOT, GIB, MEMINFO, SLICE, sizeOf, specOf } from "./config"
import { run } from "./host-commands"
import { reg } from "./registry"
import { step } from "./trace"
import { settleDeadVms, unitOf } from "./vmm"
import { builderOf } from "./builds"
import { tierOf } from "./panic"
import { isInteractive } from "./oom-priority"
import { memAvailableOf, oomKillsOf } from "./oom"
import { hurry, isWaiting } from "./pause-queue"

/**
 * What a box needs free to start, in MiB: an eighth of its RAM, 1 GiB at least
 * (`SPUNTO_FC_ADMIT_MIN_MB`). Not its whole RAM: the slice promises more than it holds on purpose —
 * a box only takes what its guest touches (an xlarge booted at 0.8 GB, § 15). Enough not to start a
 * box the OOM killer takes a few seconds later, along with one of its neighbours.
 */
export const admitMibFor = (memMib: number) => Math.max(Number(process.env.SPUNTO_FC_ADMIT_MIN_MB ?? 1024), Math.ceil(memMib / 8))

/**
 * The memory boxes can still take, in bytes: what the slice's ceiling leaves (its page cache that
 * can be dropped counts as free: `droppableCache`), within what the machine has (`MemAvailable`: its
 * containers and the host take theirs outside the slice).
 */
export function memoryRoom(m: { sliceMax?: number; sliceCurrent?: number; droppable?: number; hostAvailable?: number }) {
  const host = m.hostAvailable ?? Infinity
  if (!m.sliceMax || !Number.isFinite(m.sliceMax)) return host
  return Math.min(host, m.sliceMax - (m.sliceCurrent ?? 0) + (m.droppable ?? 0))
}

/**
 * The page cache of a cgroup the kernel drops before it kills anything, from its `memory.stat`:
 * every clean file page, the active ones too. A box's disks are zvols its VMM reads and writes
 * through the host's page cache, charged to the box: one with 1.2 GB used inside held 6.6 GB on
 * Canada, 4.1 GB of it this cache (2026-10-16), which a `memory.reclaim` emptied at once, the box
 * none the worse. `inactive_file` alone counted only 1.7 GB of it. Not shmem (a file only by name),
 * nor what is dirty or under writeback. `inactive_file` from a kernel that does not say `file`.
 */
export function droppableCache(stat: string) {
  const v = (k: string) => Number(new RegExp(`^${k} (\\d+)$`, "m").exec(stat)?.[1] ?? 0)
  if (!/^file /m.test(stat)) return v("inactive_file")
  return Math.max(0, v("file") - v("shmem") - v("file_dirty") - v("file_writeback"))
}

export async function memoryNow() {
  const show = await run("systemctl", ["show", SLICE, "-p", "MemoryMax", "-p", "MemoryCurrent", "-p", "ControlGroup"]).catch(() => "")
  const prop = (k: string) => new RegExp(`^${k}=(.*)$`, "m").exec(show)?.[1]?.trim() ?? ""
  const num = (v: string) => (/^\d+$/.test(v) ? Number(v) : undefined)
  const cg = prop("ControlGroup")
  let droppable: number | undefined
  try {
    if (cg) droppable = droppableCache(readFileSync(`${CGROUP_ROOT}${cg}/memory.stat`, "utf8")) || undefined
  } catch {}
  let hostAvailable: number | undefined
  try {
    hostAvailable = memAvailableOf(readFileSync(MEMINFO, "utf8")) || undefined
  } catch {}
  // The kernel's count of kills in the slice since it exists (boot): undefined when unreadable.
  let oomKills: number | undefined
  try {
    if (cg) oomKills = oomKillsOf(readFileSync(`${CGROUP_ROOT}${cg}/memory.events`, "utf8"))
  } catch {}
  // An empty slice is not loaded: no current usage, its ceiling still set.
  return { cgroup: cg || undefined, oomKills, sliceMax: num(prop("MemoryMax")), sliceCurrent: num(prop("MemoryCurrent")) ?? 0, droppable, hostAvailable }
}

/**
 * How far the RAM the running boxes *announce* (their sizes, not what they touched) may exceed the
 * slice's ceiling: `SPUNTO_FC_OVERCOMMIT` (1.5 by default, 0 turns it off). The room check below
 * only sees a box at its start; a guest that grows afterwards — the Spunto project's setup filled a
 * `large` to 8.3 GB (§ 18) — is taken from the slice its neighbours were admitted on, and the
 * kernel kills one. Above this ratio, no new box: a full machine said, rather than a box killed.
 * A box alone always passes it (an `xlarge` on an 8 GB slice is the operator's choice).
 */
export const overcommitRatio = () => {
  const r = Number(process.env.SPUNTO_FC_OVERCOMMIT ?? 1.5)
  return Number.isFinite(r) && r > 0 ? r : 0
}

/** Whether a box of `needMib` fits next to `committedMib` already announced, in MiB. Pure. */
export function announcedFits(p: { sliceMax?: number; ratio: number; committedMib: number; needMib: number }): boolean {
  if (!p.ratio || !p.sliceMax || !Number.isFinite(p.sliceMax) || p.committedMib <= 0) return true
  return (p.committedMib + p.needMib) * 1024 ** 2 <= p.sliceMax * p.ratio
}

/**
 * What was admitted and not yet taken: a box admitted now has not touched its RAM yet, and the next
 * admission would see that RAM as free — six creates at once all passed on the same room. Each
 * admission holds what it asked for, until its box has booted and taken it (`ADMIT_HOLD_MS`) —
 * counted twice meanwhile, on the safe side. Its announced size too, until the box is in the
 * registry as running (`committedMib`).
 */
export const held: { bytes: number; until: number; key: string; mib: number }[] = []
export const ADMIT_HOLD_MS = Number(process.env.SPUNTO_FC_ADMIT_HOLD_MS ?? 30_000)
/** In bytes, `self` aside: what `checkRoom` held for a box is there for its create, not against it. */
export const heldNow = (self?: string) => {
  const now = Date.now()
  for (let i = held.length - 1; i >= 0; i--) if (held[i]!.until <= now) held.splice(i, 1)
  return held.reduce((sum, h) => (h.key === self ? sum : sum + h.bytes), 0)
}

/**
 * What can wait — a sandbox, a job, a build (`tierOf`), unless someone is in front of it (`isInteractive`) —
 * only starts while this much stays free for the rest, MiB: `SPUNTO_FC_ADMIT_RESERVE_MB`, 0 (off) by
 * default. Without it, a box needs an eighth of its RAM free and nothing looks at it again: ten boxes of
 * 8 GB started in 4 minutes on 2026-12-31, each saw enough room, and the kernel killed one that had been
 * working for hours.
 */
export const admitReserveMib = () => settingMib("SPUNTO_FC_ADMIT_RESERVE_MB")
/**
 * What the others — services, databases, a box without the label — must find free to be made, MiB, when
 * that is more than their eighth: `SPUNTO_FC_ADMIT_FLOOR_MB`, 0 (off) by default. Not asked of a box that
 * comes back (a start) or takes the place of one just stopped (`replaces`): refused then, it would stay down.
 */
export const admitFloorMib = () => settingMib("SPUNTO_FC_ADMIT_FLOOR_MB")
const said = new Set<string>()
function settingMib(name: string): number {
  const raw = (process.env[name] ?? "").trim()
  const n = Number(raw)
  if (Number.isFinite(n) && n >= 0) return n
  if (!said.has(name + raw)) console.warn(`[firecracker] ${name}=${raw}: not a number of MiB, taken for 0 (off)`)
  said.add(name + raw)
  return 0
}

/**
 * The boxes started lately, whatever they are, for the reserve: each is expected to take half of its RAM
 * within 10 minutes. What it does not hold yet counts as taken. In memory only: a daemon that restarts
 * forgets it, and sees what those boxes hold by then.
 */
const started: { key: string; mib: number; until: number }[] = []
export const GROW_MS = 10 * 60_000
export const GROW_SHARE = 0.5
export const forgetStarted = () => void (started.length = 0)

/** What a box that holds `ramBytes` of `mib` is still expected to take. Pure. */
export const growthOf = (mib: number, ramBytes: number) => Math.max(0, mib * GROW_SHARE * 1024 ** 2 - ramBytes)

/** RAM a unit holds, without the page cache the kernel drops first. 0: not there yet. */
function ramOf(cgroup: string | undefined, unit: string): number {
  if (!cgroup) return 0
  try {
    const dir = `${CGROUP_ROOT}${cgroup}/${unit}.service`
    return Math.max(0, Number(readFileSync(`${dir}/memory.current`, "utf8")) - droppableCache(readFileSync(`${dir}/memory.stat`, "utf8")))
  } catch {
    return 0
  }
}

/** What the boxes started lately are still expected to take, in bytes — never less than what the admission holds for them (`heldNow`). */
function growthNow(self: string, cgroup?: string): number {
  const now = Date.now()
  for (let i = started.length - 1; i >= 0; i--) if (started[i]!.until <= now) started.splice(i, 1)
  let sum = 0
  for (const h of held) if (h.key !== self && !started.some((s) => s.key === h.key)) sum += h.bytes
  for (const s of started) {
    if (s.key === self) continue
    const hold = held.filter((h) => h.key === s.key).reduce((n, h) => n + h.bytes, 0)
    const vm = reg().vms[s.key]
    const build = reg().builds?.[s.key]
    // Gone or stopped meanwhile: it takes nothing more — but one that waits to be paused runs. Held: it may not be in the registry yet.
    if (!hold && !(vm && (vm.state === "creating" || vm.state === "running" || isWaiting(s.key))) && build?.state !== "running") continue
    sum += Math.max(hold, growthOf(s.mib, ramOf(cgroup, unitOf(build ? builderOf(s.key) : s.key))))
  }
  return sum
}

/** RAM announced by the boxes and builders holding some (or about to), in MiB — `self` aside. */
export function committedMib(self: string): number {
  const active = new Map<string, number>()
  for (const vm of Object.values(reg().vms)) {
    if (vm.state === "creating" || vm.state === "running" || vm.state === "stopping") active.set(vm.handle, specOf(vm).memMib)
  }
  for (const b of Object.values(reg().builds ?? {})) if (b.state === "running") active.set(b.ref, sizeOf(b.size).memMib)
  for (const h of held) if (!active.has(h.key)) active.set(h.key, h.mib)
  active.delete(self)
  let sum = 0
  for (const mib of active.values()) sum += mib
  return sum
}

/**
 * Before a box (or a builder) starts: refused while the machine cannot take it — `capacity`, so the
 * BYOC app places a new one on another machine, and the platform says why instead of a box the OOM
 * killer takes. Two checks: the room the slice really has now (`memoryRoom`), and what the running
 * boxes announce (`announcedFits`). The checks and the hold are one synchronous step after the read:
 * two admissions at once cannot both take the same room. `SPUNTO_FC_ADMIT=0` turns both off.
 * `key`: the box's handle (or the builder's ref) — itself is not its own neighbour on a start.
 * `who`: what is starting, for the two settings above; a box that comes back or replaces one says `returns`.
 * Every refusal for memory starts with "not enough memory": a caller tells it by that from a full disk.
 */
/**
 * `frees`: it runs, and is stopped before it starts again (a restart): what it holds will be free. `dry`: only to know, no
 * room is held for it, and no pause hurried.
 */
export type Who = { labels?: Record<string, string>; returns?: boolean; frees?: boolean; dry?: boolean }
export function assertMemoryRoom(size: string, key: string, memoryMib?: number, who: Who = {}) {
  return step("engine.memory_room", { "sandbox.size": size, "admission.key": key, ...(memoryMib != null ? { "sandbox.memory_mib": memoryMib } : {}) }, () => admit(size, key, memoryMib, who))
}
async function admit(size: string, key: string, memoryMib: number | undefined, who: Who) {
  if (process.env.SPUNTO_FC_ADMIT === "0") return
  // A box dead under the registry would count its size in `committedMib`: settled first.
  await settleDeadVms()
  const memMib = memoryMib ?? sizeOf(size).memMib
  const m = await memoryNow()
  const holding = heldNow(key)
  const waits = tierOf(who) === "first" && !isInteractive(who)
  const reserve = waits ? admitReserveMib() * 1024 ** 2 : 0
  const pending = reserve ? growthNow(key, m.cgroup) : holding
  const room = memoryRoom(m) - pending + (who.frees ? ramOf(m.cgroup, unitOf(key)) : 0)
  const own = admitMibFor(memMib) * 1024 ** 2
  const need = reserve ? own + reserve : waits || who.returns ? own : Math.max(own, admitFloorMib() * 1024 ** 2)
  const gb = (b: number) => (b / GIB).toFixed(1)
  const committed = committedMib(key)
  const ratio = overcommitRatio()
  if (room >= need && announcedFits({ sliceMax: m.sliceMax, ratio, committedMib: committed, needMib: memMib })) {
    if (who.dry) return
    const at = started.findIndex((s) => s.key === key)
    if (at >= 0) started.splice(at, 1)
    for (let i = held.length - 1; i >= 0; i--) if (held[i]!.key === key) held.splice(i, 1)
    started.push({ key, mib: memMib, until: Date.now() + GROW_MS })
    return void held.push({ bytes: own, until: Date.now() + ADMIT_HOLD_MS, key, mib: memMib })
  }
  // The caller gets the reason, and may only wait: without this line the machine keeps no trace of it. The next
  // pause in the queue may no longer wait (`hurry`): its box's RAM is what is missing.
  const refused = (why: string) => {
    const kind = JSON.stringify(who.labels?.["cloud.kind"] ?? "none")
    console.warn(`[firecracker] ${key} refused (kind ${kind}${isInteractive(who) ? ", interactive" : ""}, ${memMib} MB of RAM, reserve ${reserve ? "counted" : "not counted"}): ${why}${who.dry ? " — asked only to know" : hurry()}`)
    return new SandboxError(why, "capacity")
  }
  if (room >= need) {
    throw refused(
      `not enough memory on this machine for a ${size} sandbox: the sandboxes already on it announce ${gb(committed * 1024 ** 2)} GB of RAM, ` +
        `and ${gb((committed + memMib) * 1024 ** 2)} GB would be more than ${ratio}× what it gives them (${SLICE}: ${gb(m.sliceMax!)} GB) — ` +
        `their guests can grow into it, and the kernel would kill one. Stop a sandbox, or use another machine`,
    )
  }
  // Rounded down: 1.98 GB free is not "2.0 GB free" against 2.0 needed.
  const free = (Math.floor((Math.max(0, room) / GIB) * 10) / 10).toFixed(1)
  throw refused(
    `not enough memory on this machine for a ${size} sandbox: ${free} GB free for sandboxes` +
      `${m.sliceMax && Number.isFinite(m.sliceMax) ? ` (${SLICE}: ${gb(m.sliceCurrent ?? 0)} of ${gb(m.sliceMax)} GB used${pending ? `, ${gb(pending)} GB held for boxes starting` : ""})` : ""}, ${gb(need)} GB needed to start${reserve ? ` (${gb(own)} GB, and ${gb(reserve)} GB kept free for what cannot wait)` : ""} — stop a sandbox, or use another machine`,
  )
}
