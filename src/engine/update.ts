import { SandboxError, type Description, type PendingUpdate, type RefusedWhy, type Resources, type RestartResult, type UpdateInput, type UpdateResult } from "./types"
import { assertMemoryRoom } from "./admission"
import { FC_ARGS, GIB, SIZES, checkResources, rootSizeOf, specOf } from "./config"
import { ms } from "./host-commands"
import { addLabels } from "./labels"
import { oomScoreOf, setOomScore } from "./oom-priority"
import { type Change, type Settings, type Updates, type Vm, reg, save, serial, takenBy, vmOf } from "./registry"
import { canLoad, cleanShutdown, finishStop } from "./snapshots"
import { asyncTrace, background, type Outcome } from "./trace"
import { bootstrapFor, coldBoot, mmdsData, refreshDrives, settleIfDead, stopVmm, unitActive, unitOf } from "./vmm"
import { diskToGrow, volDataset } from "./volumes"
import { assertPoolRoom, ds, growTo, volsizeOf } from "./zfs"

// ── A box changed after its create, and started again (BAC-759) ─────────────
//
// Its size, its CPU and memory, its env take a cold boot. What was asked waits **beside** the box's own settings, which stay
// those it runs with: a pause gives the same env back at its resume (the init starts the bootstrap again for another one),
// and a RAM only loads into as much memory as it had. Every cold boot takes what waits (`bootFresh`): the one of a
// `restart`, and a plain start after a stop.
//
// All of it is in `reg().updates`, not in the box's record: an engine from before it lists whole records, their `env`
// aside, and would show the values that wait. That engine keeps what it does not know, and boots the settings in service.

const MMDS_LIMIT = Number(FC_ARGS[FC_ARGS.indexOf("--mmds-size-limit") + 1])
/** What Linux takes of one variable (MAX_ARG_STRLEN), and what a box is let have of them all: past it, no program starts in the guest. */
const ENV_VAR_MAX = 131_072
const ENV_MAX = 1024 ** 2

/** What waits for this box, if anything does. One of another box that had this handle (destroyed by an older engine) is nobody's. */
function updatesOf(vm: Vm): Updates | undefined {
  const u = reg().updates?.[vm.handle]
  return u?.of === vm.createdAt ? u : undefined
}
function writable(vm: Vm): Updates {
  const all = (reg().updates ??= {})
  return updatesOf(vm) ?? (all[vm.handle] = { of: vm.createdAt })
}
/** Nothing left to say of it: no record. */
function tidy(vm: Vm) {
  const u = updatesOf(vm)
  if (u && !u.pending && !u.trying && !u.restart && !u.failed) delete reg().updates![vm.handle]
}
/** The box is gone, and what waited for it. */
export function forgetUpdates(vm: Vm) {
  if (updatesOf(vm)) delete reg().updates![vm.handle]
}

const settingsOf = (vm: Vm): Settings => ({ size: vm.size, ...(vm.resources ? { resources: vm.resources } : {}), env: vm.env })
function withChange(s: Settings, c?: Change): Settings {
  const env = { ...s.env }
  for (const [k, v] of Object.entries(c?.env ?? {})) {
    if (v === null) delete env[k]
    else env[k] = v
  }
  return { ...(c?.machine ?? { size: s.size, ...(s.resources ? { resources: s.resources } : {}) }), env }
}
/** `b` on top of `a`. */
function join(a?: Change, b?: Change): Change | undefined {
  if (!a || !b) return a ?? b
  const env = { ...a.env, ...b.env }
  const machine = b.machine ?? a.machine
  return { at: b.at, ...(machine ? { machine } : {}), ...(Object.keys(env).length ? { env } : {}) }
}
/** What of `c` changes something in `s`: a value the box has already waits for nothing. */
function needed(c: Change, s: Settings): Change | undefined {
  const env = Object.fromEntries(Object.entries(c.env ?? {}).filter(([k, v]) => (v === null ? Object.hasOwn(s.env, k) : s.env[k] !== v)))
  const same = (m: NonNullable<Change["machine"]>) => m.size === s.size && specOf(m).cpus === specOf(s).cpus && specOf(m).memMib === specOf(s).memMib
  const machine = c.machine && !same(c.machine) ? c.machine : undefined
  if (!machine && !Object.keys(env).length) return undefined
  return { at: c.at, ...(machine ? { machine } : {}), ...(Object.keys(env).length ? { env } : {}) }
}
/**
 * `change`, read when the room for it was looked at, goes with the boot that comes: with the lock of it, and nothing awaited
 * before the registry says so. What was asked since waits for the next boot, counted from the settings of this one: a
 * variable given back its value too.
 */
function take(vm: Vm, change: Change | undefined) {
  if (!change) return
  const u = writable(vm)
  const asked = u.pending
  delete u.pending
  if (asked === change) return
  const from = withChange(settingsOf(vm), change)
  const { env, ...machine } = withChange(settingsOf(vm), asked)
  const gone = Object.fromEntries(Object.keys(from.env).filter((k) => !Object.hasOwn(env, k)).map((k) => [k, null]))
  const rest = needed({ at: asked?.at ?? change.at, machine, env: { ...gone, ...env } }, from)
  if (rest) u.pending = rest
}
function put(vm: Vm, s: Settings) {
  vm.size = s.size
  vm.env = s.env
  if (s.resources) vm.resources = s.resources
  else delete vm.resources
}

/** The box as its next cold boot makes it: to check what that boot needs, never to keep. */
export const nextOf = (vm: Vm): Vm => {
  const next = { ...vm }
  put(next, withChange(settingsOf(vm), updatesOf(vm)?.pending))
  return next
}

// ── What is said of it: names, never a value ────────────────────────────────

const machineView = (s: { size: string; resources?: Resources }) => ({ size: s.size, resources: { cpus: specOf(s).cpus, memoryMib: specOf(s).memMib } })
function pendingView(c: Change): PendingUpdate {
  const removed = Object.entries(c.env ?? {}).filter(([, v]) => v === null).map(([k]) => k)
  return { since: c.at, ...(c.machine ? machineView(c.machine) : {}), ...(c.env ? { env: Object.keys(c.env) } : {}), ...(removed.length ? { envRemoved: removed } : {}) }
}

/** Settings being tried are not in service before the boot went through. A box said running has gone through it. */
const triedBy = (vm: Vm) => (vm.state === "running" ? undefined : updatesOf(vm)?.trying)
/** All that is not in service yet, with `pending` for what waits. */
const waitsWith = (vm: Vm, pending: Change | undefined) => join(join(triedBy(vm)?.change, updatesOf(vm)?.restart?.change), pending)

/** `describe`'s part: what it runs with, what waits, why the last change did not take. */
export function updateView(vm: Vm): Pick<Description, "current" | "pending" | "updateFailed"> {
  const u = updatesOf(vm)
  const trying = triedBy(vm)
  const waits = waitsWith(vm, u?.pending)
  const now = trying?.before ?? settingsOf(vm)
  return {
    current: { ...machineView(now), env: Object.keys(now.env) },
    ...(waits ? { pending: pendingView(waits) } : {}),
    ...(u?.failed ? { updateFailed: u.failed } : {}),
  }
}

// ── The boot ────────────────────────────────────────────────────────────────

/**
 * A cold boot, with `change` from now on. One that does not go through gives the box its settings back and boots it with
 * them: the reason stays (`updateFailed`), the change does not wait any more, or every start would fail on it again.
 * What to go back to is in the registry before the new settings are: a daemon that stops here leaves no mix of the two.
 */
export async function bootFresh(vm: Vm, change: Change | undefined): Promise<void> {
  if (change) {
    const u = writable(vm)
    // Settings still being tried never booted: what they replaced is what to go back to.
    u.trying = { before: u.trying?.before ?? settingsOf(vm), change: join(u.trying?.change, change)! }
    put(vm, withChange(settingsOf(vm), change))
    save()
    // The system disk a larger size has: no reason not to boot on the one there is.
    if (change.machine) await growTo(ds.root(vm.handle), rootSizeOf(vm)).catch((err) => console.warn(`[firecracker] ${vm.handle}: system disk not grown to ${rootSizeOf(vm)} (${why(err)})`))
  }
  const trying = updatesOf(vm)?.trying
  try {
    await coldBoot(vm)
    if (!trying) return
    console.log(`[firecracker] ${vm.handle}: updated (${said(trying.change)})`)
    delete writable(vm).failed
  } catch (err) {
    if (!trying || vm.state === "destroying") throw err
    console.warn(`[firecracker] ${vm.handle}: did not boot with its new settings (${said(trying.change)}): ${why(err)} — back to those before`)
    await stopVmm(vm.handle)
    put(vm, trying.before)
    const u = writable(vm)
    // Counted from the settings that did not boot: what these have already waits for nothing.
    const waits = u.pending && needed(u.pending, settingsOf(vm))
    if (waits) u.pending = waits
    else delete u.pending
    writable(vm).failed = failure(err, trying.change)
    delete writable(vm).trying
    // Still the restart under way: its second boot is counted from here (`restartOf`), for a stop or a daemon that comes meanwhile.
    const r = restartOf(vm)
    if (r) r.starts = vm.starts ?? 0
    save()
    await coldBoot(vm)
  }
  // Saved by the caller, with the state the box is in.
  delete writable(vm).trying
  tidy(vm)
}

const why = (err: unknown) => (err instanceof Error ? err.message : String(err))
const failure = (err: unknown, change?: Change) => ({ at: new Date().toISOString(), reason: why(err), ...(change ? { update: pendingView(change) } : {}) })
function said(c: Change) {
  const v = pendingView(c)
  return [v.resources && `${v.size}, ${v.resources.cpus} CPU, ${v.resources.memoryMib} MiB`, v.env && `env ${v.env.join(", ")}`].filter(Boolean).join("; ")
}

/** The boot of a start, with what it read of what waited (`pendingOf`) as it looked at the room. */
export async function bootWith(vm: Vm, change: Change | undefined) {
  take(vm, change)
  await bootFresh(vm, change)
}
/** A start whose RAM did not load boots after all, and only its old memory was asked for: what waits is taken if it fits, else it goes on waiting. */
export async function bootLate(vm: Vm) {
  let change = updatesOf(vm)?.pending
  if (change?.machine) {
    const next = nextOf(vm)
    await assertMemoryRoom(next.size, vm.handle, specOf(next).memMib, { labels: vm.labels, returns: true }).catch(() => (change = undefined))
  }
  await bootWith(vm, change)
}
/** What a start that boots takes. */
export const pendingOf = (vm: Vm) => updatesOf(vm)?.pending

// ── restart ─────────────────────────────────────────────────────────────────

/**
 * The restart under way, if this box is in one. It is `stopping` meanwhile, as for a stop: an engine from before this one
 * ends that stop. Coming back after it, this one must not take a later stop for the restart: `starts` tells them apart.
 */
export function restartOf(vm: Vm) {
  const r = updatesOf(vm)?.restart
  return r && vm.state === "stopping" && vm.stopKind === "stop" && (vm.starts ?? 0) <= r.starts + 1 ? r : undefined
}

/** What keeps this box from being restarted now; undefined when it can be. */
function notNow(vm: Vm, dropMemory: boolean): SandboxError | undefined {
  const no = (message: string, reason?: RefusedWhy) => new SandboxError(message, "invalid", reason)
  if (restartOf(vm)) return no("already restarting: ask again after", "busy")
  if (vm.state === "creating") return no("still being created", "busy")
  if (vm.state === "destroying") return no("being destroyed")
  if (vm.state === "archived") return no("this sandbox is archived: restore it first")
  if (vm.state === "stopping") return no(`this sandbox is ${vm.stopKind === "stop" ? "stopping" : "pausing"}: ask again after`, "busy")
  if (vm.state === "running" && vm.frozenAt) return no("the machine's disk pool is nearly full and holds this sandbox paused: it cannot be restarted until it resumes", "frozen")
  // Begun now, the restart would find what these leave of the box: running again, or archived.
  const taken = takenBy(vm.handle)
  if (taken) return no(`this sandbox is ${taken}: ask again after`, "busy")
  if (isPaused(vm) && !dropMemory) return no("this sandbox is paused: a restart would lose its memory and the programs in it. Resume it first, or ask with `dropMemory`; an update can also wait for its next boot (`apply: \"next-boot\"`)", "paused")
}
const isPaused = (vm: Vm) => vm.state === "stopped" && canLoad(vm.snapshot)
const canRestart = (vm: Vm) => vm.state === "running" || isPaused(vm)

/** Everything a restart with `next` needs, looked at while the box still runs. The room it holds now will be free. */
async function assertRestarts(vm: Vm, next: Vm, dry: boolean) {
  assertBoots(next)
  await assertMemoryRoom(next.size, vm.handle, specOf(next).memMib, { labels: next.labels, returns: true, frees: vm.state === "running", dry })
}
/** The same for the start of one that does not run, with `next`: itself when its RAM is to be loaded. */
export const assertStarts = (vm: Vm, next: Vm, dry = false) => assertMemoryRoom(next.size, vm.handle, specOf(next).memMib, { labels: vm.labels, returns: true, dry })

/** Anything but a boolean is refused: taken for false, it would do what its caller only wanted to know. */
export function isDry(dryRun: unknown): boolean {
  if (dryRun !== undefined && typeof dryRun !== "boolean") throw new SandboxError("dryRun: true or false", "invalid")
  return dryRun === true
}

/** What the guest is handed has limits, and past them the box boots with no program in it. */
function assertBoots(next: Vm) {
  try {
    bootstrapFor(next, next.bootstrap)
  } catch (err) {
    throw new SandboxError(`with this env, ${why(err)}`, "invalid")
  }
  const all = Object.entries(next.env).map(([k, v]) => Buffer.byteLength(k) + Buffer.byteLength(v) + 2)
  if (all.reduce((a, b) => a + b, 0) > ENV_MAX) throw new SandboxError(`the env is too long: ${ENV_MAX / 1024} KiB at most, all its variables together`, "invalid")
  if (Buffer.byteLength(JSON.stringify(mmdsData(next))) > MMDS_LIMIT) throw new SandboxError("the env is too long for this sandbox", "invalid")
}

/** From here on the box is being restarted, `change` taken along. Nothing is awaited before it is in the registry. */
function begin(vm: Vm, change: Change | undefined) {
  take(vm, change)
  const u = writable(vm)
  u.restart = { starts: vm.starts ?? 0, ...(change ? { change } : {}) }
  delete u.failed
  vm.state = "stopping"
  vm.stopKind = "stop"
  vm.stoppedWhy = undefined
  save()
  const trace = background("sandbox.restart", { "sandbox.id": vm.sandboxId, "sandbox.handle": vm.handle, "sandbox.size": vm.size, "sandbox.update": !!change })
  void serial(vm.handle, () => trace.run(() => finishRestart(vm), () => outcomeOf(vm))).catch((err) => console.error(`[firecracker] restart ${vm.handle} failed:`, err))
  return asyncTrace(trace.traceId)
}
function outcomeOf(vm: Vm): Outcome {
  const failed = updatesOf(vm)?.failed
  return { outcome: vm.state === "destroying" ? "missing" : vm.state, ...(failed ? { detail: failed.reason } : {}) }
}

/**
 * The slow half: a clean shutdown, then the boot. Every step can be taken again, as a daemon that starts does (`resume`,
 * host.ts): shut down once more what is there, half booted or not, and boot it with whatever the registry says.
 */
export async function finishRestart(vm: Vm): Promise<void> {
  const r = restartOf(vm)
  if (!r) return
  const t0 = performance.now()
  // Gone, or taken over by a destroy, after any wait.
  const mine = () => vm.state === "stopping"
  const over = () => {
    vm.stopKind = undefined
    delete writable(vm).restart
    tidy(vm)
    save()
  }
  try {
    await cleanShutdown(vm)
    await stopVmm(vm.handle)
    if (!mine()) return
    vm.snapshot = undefined
    vm.frozenAt = undefined
    if (r.thenStop) {
      // Stopped for good before it came back: what it was restarted for waits for its next start.
      if (r.change) writable(vm).pending = join(r.change, writable(vm).pending)
      vm.state = "stopped"
      return over()
    }
    const { change } = r
    delete r.change
    r.starts = vm.starts ?? 0
    if (!change) save()
    await bootFresh(vm, change)
    if (!mine()) return
    vm.error = undefined
    vm.died = undefined
    vm.timings = { ...vm.timings, restartMs: ms(t0) }
    console.log(`[firecracker] ${vm.handle} restarted in ${ms(t0)} ms`)
    if (r.thenStop) {
      // Asked to stop while it booted: no moment in between where it is said running.
      delete writable(vm).restart
      tidy(vm)
      save()
      return await finishStop(vm)
    }
    vm.state = "running"
    over()
  } catch (err) {
    if (!mine()) return
    await stopVmm(vm.handle).catch(() => {})
    vm.state = "stopped"
    vm.stoppedWhy = `its restart failed (${why(err)})`
    const u = writable(vm)
    // Nor with its old settings, when it had new ones: both are said.
    u.failed = { ...failure(err), ...(u.failed ? { reason: `${u.failed.reason}; then, with its settings before: ${why(err)}`, update: u.failed.update } : {}) }
    over()
    throw err
  }
}

/** As the daemon starts: a restart it left halfway goes on; what an older engine made of one is put back in order. True when it is taken care of. */
export function resumeRestart(vm: Vm): boolean {
  const u = updatesOf(vm)
  if (!u) return false
  const r = restartOf(vm)
  if (r) {
    console.log(`[firecracker] ${vm.handle}: its restart was interrupted, taken up again`)
    r.starts = vm.starts ?? 0
    save()
    void serial(vm.handle, () => finishRestart(vm)).catch((err) => console.error(`[firecracker] restart ${vm.handle} failed:`, err))
    return true
  }
  if (!u.restart && !(u.trying && vm.state === "running")) return false
  if (u.restart?.change) u.pending = join(u.restart.change, u.pending)
  delete u.restart
  if (vm.state === "running") delete u.trying
  tidy(vm)
  save()
  return false
}

/** `start`: it is not running, its caller starts it. Never with `dry`: what that start needs is looked at here. */
export async function restartVm(handle: string, dropMemory: boolean, dry: boolean): Promise<RestartResult | "start"> {
  const vm = vmOf(handle)
  // The same call again, its answer lost: one restart, not two.
  const said = dry ? { dryRun: true as const } : {}
  if (restartOf(vm)) return { ...said, restarting: true }
  await settleIfDead(vm)
  const refuse = () => {
    const no = notNow(vm, dropMemory)
    if (no) throw no
  }
  refuse()
  const starting = !canRestart(vm)
  if (starting && !dry) return "start"
  // What waits is read once: one that comes while the room is looked at was not counted in it.
  const change = pendingOf(vm)
  const starts = vm.starts
  await (starting ? assertStarts(vm, nextOf(vm), dry) : assertRestarts(vm, nextOf(vm), dry))
  if (restartOf(vm)) return { ...said, restarting: true }
  refuse()
  if (canRestart(vm) === starting || vm.starts !== starts) throw new SandboxError("this sandbox was stopped or started meanwhile: ask again", "invalid", "busy")
  if (dry) return { dryRun: true, restarting: !starting }
  return { restarting: true, ...begin(vm, change) }
}

// ── update ──────────────────────────────────────────────────────────────────

const FIELDS = ["handle", "sandboxId", "apply", "env", "size", "resources", "disks", "labels", "dropMemory", "dryRun"]
const object = (v: unknown, what: string) => {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new SandboxError(`${what}: an object expected`, "invalid")
  return v as Record<string, unknown>
}

/** What the caller asks, checked on its own. */
function checkInput(input: UpdateInput) {
  for (const [k, v] of Object.entries(input)) {
    if (v === undefined || FIELDS.includes(k)) continue
    if (["image", "registryAuth", "from"].includes(k)) throw new SandboxError("the image of a sandbox cannot change: its disk was made from it, and holds what was written since. Make another sandbox", "invalid")
    throw new SandboxError(`${k}: cannot be updated (env, size, resources, disks, labels)`, "invalid")
  }
  if (input.apply !== "restart" && input.apply !== "next-boot") throw new SandboxError('apply: "restart" or "next-boot"', "invalid")
  if (input.size != null && !SIZES.some((s) => s.id === input.size)) throw new SandboxError(`no size ${input.size} (${SIZES.map((s) => s.id).join(", ")})`, "invalid")
  if ((input.resources as Resources | undefined)?.diskGb != null) throw new SandboxError("resources.diskGb: a disk grows by its name, disks: { root: … }", "invalid")
  const env = input.env == null ? undefined : (object(input.env, "env") as Record<string, string | null>)
  for (const [k, v] of Object.entries(env ?? {})) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new SandboxError(`not an environment variable name: ${k.slice(0, 80)}`, "invalid")
    if (v !== null && (typeof v !== "string" || v.includes("\0"))) throw new SandboxError(`${k}: a value is a string, without a NUL character, or null to take the variable away`, "invalid")
    if (v !== null && Buffer.byteLength(k) + Buffer.byteLength(v) + 2 > ENV_VAR_MAX) throw new SandboxError(`${k}: too long, a variable takes ${ENV_VAR_MAX / 1024} KiB at most`, "invalid")
    if (v === null && k === "SPUNTO_SANDBOX_TOKEN") throw new SandboxError(`${k} cannot be taken away: nothing starts in a sandbox without it`, "invalid")
  }
  const disks = input.disks == null ? [] : Object.entries(object(input.disks, "disks"))
  return { env, resources: checkResources(input.resources), disks }
}

export async function updateVm(input: UpdateInput): Promise<UpdateResult> {
  const { env, resources, disks } = checkInput(input)
  const dry = isDry(input.dryRun)
  const vm = vmOf(input.handle)
  const now = input.apply === "restart"
  await settleIfDead(vm)
  const refuse = () => {
    const no = now ? notNow(vm, input.dropMemory === true) : ["creating", "destroying", "archived"].includes(vm.state) ? notNow(vm, true) : undefined
    if (no) throw no
  }
  refuse()
  addLabels({ labels: {} }, input.labels)

  /** What will wait once this is added, by what the box will run with before it. */
  const asked = (): Change | undefined => {
    const u = updatesOf(vm)
    const base = withChange(settingsOf(vm), u?.restart?.change)
    const from = withChange(base, u?.pending)
    // Another size is its CPU and its memory: what replaced the old one's goes with it. A disk never shrinks: its size stays.
    const kept = input.size != null ? (from.resources?.diskGb != null ? { diskGb: from.resources.diskGb } : undefined) : from.resources
    const own = { ...kept, ...resources }
    const machine = input.size != null || resources ? { size: input.size ?? from.size, ...(Object.keys(own).length ? { resources: own } : {}) } : undefined
    const more: Change = { at: new Date().toISOString(), ...(machine ? { machine } : {}), ...(env ? { env } : {}) }
    return machine || env ? needed(join(u?.pending, more)!, base) : u?.pending
  }
  const nextWith = (change?: Change): Vm => {
    const next = { ...vm }
    put(next, withChange(withChange(settingsOf(vm), updatesOf(vm)?.restart?.change), change))
    if (input.labels) next.labels = { ...vm.labels, ...input.labels }
    return next
  }

  const work = async (): Promise<UpdateResult> => {
    refuse()
    if (reg().vms[vm.handle] !== vm) throw new SandboxError(`no such sandbox ${vm.handle}`, "not_found")
    // All of it is looked at before any of it is done: a refusal leaves the box as it was, its disks included.
    const toGrow: { dataset: string; gb: number }[] = []
    for (const [name, gb] of disks) toGrow.push({ dataset: await diskToGrow(vm, name, gb as number), gb: gb as number })
    if (toGrow.length) await assertPoolRoom({ grow: true })
    const checked = asked()
    const starts = vm.starts
    if (checked) assertBoots(nextWith(checked))
    const looked = now && !!checked && canRestart(vm)
    if (looked) await assertRestarts(vm, nextWith(checked), dry)

    if (!dry) for (const { dataset, gb } of toGrow) await growTo(dataset, `${gb}G`)
    const running = !dry && vm.state === "running" && !!toGrow.length && (await unitActive(vm.handle))
    if (running) await refreshDrives(vm.handle, vm)
    // Nothing is awaited from here to the restart. Another update may have come through meanwhile: counted again with it. A
    // restart takes what was looked at, the rest waits (`take`).
    refuse()
    const change = asked()
    const restarting = now && !!change && canRestart(vm)
    if (restarting && (!looked || vm.starts !== starts)) throw new SandboxError("this sandbox was started or changed meanwhile: ask again", "invalid", "busy")
    if (dry) {
      const waits = waitsWith(vm, change)
      return { dryRun: true, restarting, ...(waits ? { pending: pendingView(waits) } : {}) }
    }
    const before = oomScoreOf(vm)
    addLabels(vm, input.labels)
    const score = oomScoreOf(vm)
    if (change) {
      const u = writable(vm)
      u.pending = change
      delete u.failed
    } else if (updatesOf(vm)?.pending) delete writable(vm).pending
    tidy(vm)
    save()
    const trace = restarting ? begin(vm, checked) : {}
    if (change && !restarting) console.log(`[firecracker] ${vm.handle}: to update at its next cold boot (${said(change)})`)
    if (!restarting && vm.state === "running" && score !== before) await setOomScore(unitOf(vm.handle), score).catch((err) => console.warn(`[firecracker] ${vm.handle}: OOM priority not set (${why(err)})`))
    return { restarting, ...pick(updateView(vm)), ...(toGrow.length ? { disks: await sizesOf(vm), resizeInGuest: running && !restarting } : {}), ...trace }
  }
  // Its disks change under the lock of its starts and stops, as for `grow`. The rest does not wait for a pause that may take minutes.
  return disks.length ? serial(vm.handle, work) : work()
}
const pick = ({ pending }: Pick<Description, "pending">) => (pending ? { pending } : {})

/** Every disk of a box, in GiB, by name. */
export async function sizesOf(vm: Vm): Promise<Record<string, number>> {
  const gbOf = async (d: string) => Math.round((await volsizeOf(d)) / GIB)
  const disks: Record<string, number> = { root: await gbOf(ds.root(vm.handle)) }
  for (const v of vm.volumes ?? [{ name: "workspace" }]) disks[v.name] = await gbOf(volDataset(vm.sandboxId, v.name))
  return disks
}

/** The env a box runs with, its values: for the daemon that gave them, in this process. Never in an answer. */
export function envInService(handle: string): Record<string, string> | undefined {
  const vm = reg().vms[handle]
  return vm && { ...((vm.state === "running" ? undefined : updatesOf(vm)?.trying?.before) ?? vm).env }
}
