import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { SandboxError } from "./types"
import { STATE } from "./config"
import { stepSync } from "./trace"
import type { PendingUpdate, RamKind, Resources, TemplateExportStatus, TemplateManifest } from "./types"
import type { StopReason } from "./oom"

// ── Registry ────────────────────────────────────────────────────────────────

export type Snapshot = {
  vmstate: string
  mem: string
  /** The mem file is this box's own (not a template's): a Diff can be merged into it. */
  own: boolean
  /**
   * The RAM still matches the disk: true only after a `saveRam` that went through, false as soon as
   * it is loaded. Once the box has run, its disk moved on — loading that RAM again (after a crash,
   * a host reboot, a VMM the OOM killer took) would put stale page cache and ext4 state over a newer
   * disk. The file stays, as the base a Diff is merged into; it is never loaded as is again.
   */
  loadable: boolean
  /**
   * The kernel in that RAM (`kernelId`). One other than the machine's means a box that would keep
   * running an old kernel: the start shuts it down cleanly and boots the disk on the current one.
   * Absent: a RAM saved before kernels were tracked — the CI kernel, so not ours.
   */
  kernel?: string
  at: string
}

/** A data volume as the registry keeps it. */
export type Volume = { name: string; sizeGb: number; mount: string; persist: "box" | "keep" }

export type Vm = {
  handle: string
  sandboxId: string
  name: string
  size: string
  /** `CreateInput.resources`: what replaces its size's CPU, memory, system disk. Absent: the size's own. */
  resources?: Resources
  /** `CreateInput.volumes`, checked. Absent: a box from before them, its implicit `workspace` (`volumes.ts`). */
  volumes?: Volume[]
  image: string
  imageId?: string
  /** Its /30 in 10.89.0.0/16. */
  net: number
  /** The platform's env, token included — fed to the box through MMDS at every boot and load. */
  env: Record<string, string>
  /** The platform's labels for the box (`CreateInput.labels`): shown by `ctl list`; `cloud.kind` says its tier in a pool panic (`tierOf`) and, with `cloud.restartable`, its place when the memory runs out (`oomScoreOf`). */
  labels?: Record<string, string>
  bootstrap: string
  /** The bootstrap of its create, kept once `setBootstrap` replaced it: what `original: true` brings back. */
  originalBootstrap?: string
  /** How many times its microVM was started, at a boot or on a RAM, whoever asked (`Description.starts`). Absent: none since this is counted. */
  starts?: number
  /** `setBootExtra`: a script run beside `bootstrap` at each cold boot. */
  bootExtra?: string
  /** Its RAM was started with some of its env in the bootstrap rather than in the env file (guest-env.ts). */
  envMoved?: boolean
  /** Set while the pool panic holds the box paused (`panic.ts`): survives a restart of the daemon, so the box is resumed. */
  frozenAt?: string
  /** `destroying` stays in the registry until the disks are gone: a failure is seen, and retried at the next start. */
  state: "creating" | "running" | "stopping" | "stopped" | "archived" | "destroying" | "error"
  /**
   * Of the `stopping` in progress (RFC 0039 § 20): `pause` writes the RAM (a start resumes it),
   * `stop` shuts the guest down and drops it (a start boots) — a pause whose RAM could not be kept
   * becomes one. Absent: a pause (before § 20).
   */
  stopKind?: "pause" | "stop"
  /** Of the destroy in progress: a rebuild keeps /workspace. */
  keepVolumes?: boolean
  step?: string
  error?: string
  /** RAM of a stopped box, loadable or not (`Snapshot.loadable`). None: the next start boots from the disk. */
  snapshot?: Snapshot
  /** Diff snapshots are possible: the running VM tracks dirty pages and was loaded from `snapshot.mem`. */
  diffable?: boolean
  /** Found stopped rather than stopped on purpose (a host reboot): what was seen. Cleared at the next start, and by an archive. */
  stoppedWhy?: string
  /**
   * Of a box found `stopped` because its VMM died on its own (the OOM killer, a crash): its unit's
   * record (`deathOf`), read before a start wipes it — `describe` keeps saying `error` and why.
   * Cleared by a start, a stop (the platform saw it and wants it just stopped) and an archive.
   */
  died?: { result: string; detail: string; reason?: StopReason; at?: string }
  /** Booted from its disk and not written since: a Diff holds all of its memory (`ramKindOf`). */
  sinceBoot?: boolean
  /** Loaded from a template's memory file (a model, a prebuild): what a Diff of it goes over. */
  base?: string
  /** The template (its RAM is loaded at first start) or the build (its disk is booted) it came from. */
  from?: string
  /** The kernel it booted, carried by its RAM: what its next snapshot records. */
  kernel?: string
  archive?: { at: string; root: string; ws?: string; bytes: number }
  timings?: Record<string, number>
  createdAt: string
}

/**
 * A frozen box: its RAM and device state in its memory dataset (`<dataset>/mem/<ref>`, `@ready`),
 * its disks snapshotted at the same instant. Four kinds:
 *  - `prebuild` (no `kind`, the old path): reusable, its disks clones of its own
 *    (`<dataset>/templates/<ref>-{root,ws}@ready`) so the box it came from can go;
 *  - `user`: the same, for one member's sandboxes of one project (a model with their secrets);
 *  - `disks`: a `user` without RAM (`snapshotDisks`) — `vmstate` and `mem` empty, its boxes boot
 *    its disks, postStart included;
 *  - `fork`: one copy, once — its disks are the source's `@<ref>` snapshots, its memory dataset is
 *    renamed to be the copy's own, and the record goes when the copy is made.
 */
export type Template = {
  ref: string
  handle: string
  size: string
  /** Its source's `resources`: a copy runs the same machine. */
  resources?: Resources
  /** `disks` only: its source's `volumes` (a box from it has them), and those it holds a copy of (`volumeDisks`: the others are made empty). Absent: a box from before volumes, root and workspace. */
  volumes?: Volume[]
  volumeDisks?: string[]
  kind?: "prebuild" | "user" | "disks" | "fork"
  state: "pending" | "ready" | "error"
  error?: string
  /** Empty for `disks`: nothing to load. */
  vmstate: string
  mem: string
  kernel?: string
  /** A fork's disks: the source's snapshots, cloned as they are. */
  disks?: { root: string; ws?: string }
  /** How long the source was paused, and what its RAM was written as. */
  pauseMs?: number
  ramKind?: RamKind
  createdAt: string
  /** Its disks sent to a bucket, or on their way (transfers.ts): never an address. An older engine ignores it. */
  export?: TemplateExportStatus & { manifest: TemplateManifest }
  /** It came from a bucket, or is on its way. `digest`: of what was asked. `left`: a failed one's disks may still be there. */
  import?: { digest: string; disks: string[]; left?: boolean }
}
/**
 * `digest`: what `image` pointed at when it was unpacked — absent for the disks of before 2026-11-10,
 * keyed by the reference alone. `private`: pulled with `registryAuth` — given only to a create whose
 * credentials the registry has just said yes to (`resolveImage`); the credentials are not kept.
 */
export type Image = { id: string; image: string; digest?: string; private?: true; state: "ready" | "error"; error?: string; bytes?: number; createdAt: string
  /** When a box or a build was last made from it, or it was last seen with clones (to a day). Absent: not known, as a `Build`'s. */
  usedAt?: string
}
/**
 * A project version's recipe, run in a builder microVM (RFC 0037 `build`): its root disk, snapshotted
 * `@ready` in `<dataset>/builds/<ref>`, is what `create({ from: ref })` clones. The log is the
 * builder's serial console (`builds/<ref>/console.log`), read again at every `buildStatus`.
 */
export type Build = {
  ref: string
  buildId: string
  image: string
  size: string
  net: number
  state: "running" | "ready" | "failed"
  phase: string
  /** The host's own lines around the recipe's (its steps), in order: before the builder, after it. */
  pre: string
  post: string
  error?: string
  bytes?: number
  /** Its builder is held paused by the pool panic, as a box's `frozenAt`. */
  frozenAt?: string
  timings?: Record<string, number>
  createdAt: string
  /**
   * When a box was last made from it, or it was last seen with clones (to a day). Absent on a build
   * from before this was kept: its last use is not known, `pruneUnusedBuilds` counts from its first look.
   */
  usedAt?: string
}
/** What a box runs with that an `update` can change. */
export type Settings = { size: string; resources?: Resources; env: Record<string, string> }
/** What waits for a box's next cold boot: its size and resources as they will be, whole, and the variables that change (null: one that goes). */
export type Change = { at: string; machine?: { size: string; resources?: Resources }; env?: Record<string, string | null> }
/**
 * Of a box that exists, what was asked of it since (update.ts). Beside its record, which an older engine shows whole in
 * its `list`, and which is what the box runs with.
 */
export type Updates = {
  /** The box's `createdAt`: a handle is used again, by a rebuild. */
  of: string
  /** For its next cold boot. */
  pending?: Change
  /** Its record holds new settings no boot went through with yet: those to go back to. */
  trying?: { before: Settings; change: Change }
  /** A restart under way, with what it takes along. `starts`: the box's when it began; `thenStop`: a stop came meanwhile. */
  restart?: { starts: number; change?: Change; thenStop?: boolean }
  /** Why the last one did not take. */
  failed?: { at: string; reason: string; update?: PendingUpdate }
}
export type Registry = {
  vms: Record<string, Vm>
  templates: Record<string, Template>
  images: Record<string, Image>
  builds: Record<string, Build>
  /** Memory datasets to destroy once nothing maps their file any more (`destroyMem`). */
  memGraveyard?: string[]
  /** By handle. An engine from before it keeps it as it is, and ignores it. */
  updates?: Record<string, Updates>
}

export let registry: Registry | null = null
export const registryFile = () => join(STATE, "registry.json")

/**
 * Only a file that is not there, nor the `.prev` of one, is an empty registry. One that cannot be read is an error, at
 * every call until it can be: taken for empty, every box would be `missing`, a destroy would answer yes, and the next
 * save would forget them.
 */
export function reg(): Registry {
  if (registry) return registry
  let read: Registry
  try {
    read = JSON.parse(readFileSync(registryFile(), "utf8")) as Registry
    if (!read || typeof read.vms !== "object" || !read.vms) throw new Error("no `vms` in it")
  } catch (err) {
    // Never the parser's own words: they quote the file, which holds the boxes' env.
    const code = (err as NodeJS.ErrnoException).code
    if (code !== "ENOENT" || existsSync(`${registryFile()}.prev`)) throw new SandboxError(`the registry ${registryFile()} cannot be read (${code ?? "not a registry"}): nothing is done until it is repaired (the one before it: ${registryFile()}.prev)`)
    read = { vms: {}, templates: {}, images: {}, builds: {} }
  }
  read.templates ??= {}
  read.images ??= {}
  read.builds ??= {}
  return (registry = read)
}

export function save() {
  stepSync("registry.save", undefined, () => {
    mkdirSync(STATE, { recursive: true, mode: 0o700 })
    const tmp = `${registryFile()}.tmp`
    writeFileSync(tmp, JSON.stringify(reg(), null, 2), { mode: 0o600 })
    // The one before stays beside, to repair from (a link: the registry itself is there at every moment). Never read here.
    const prev = `${registryFile()}.prev`
    try {
      rmSync(prev, { force: true })
      linkSync(registryFile(), prev)
    } catch {
      // The first save of a new machine, or no room for a name: the save goes on.
    }
    renameSync(tmp, registryFile())
  })
}

export function vmOf(handle: string): Vm {
  const vm = reg().vms[handle]
  if (!vm) throw new SandboxError(`no such sandbox ${handle}`, "not_found")
  return vm
}

/** One operation at a time per box (a start waits for the stop that is still saving RAM). */
export const locks = new Map<string, Promise<unknown>>()
export function serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(key) ?? Promise.resolve()
  const next = prev.catch(() => {}).then(fn)
  locks.set(key, next)
  void next.finally(() => locks.get(key) === next && locks.delete(key)).catch(() => {})
  return next
}

/**
 * What has a box its state does not say: a start leaves it `stopped` until it runs, an archive until it is sent, and each
 * then writes the state it ends in. From before the lock, which may make them wait. In memory: gone with the daemon, as they are.
 */
const taken = new Map<string, string[]>()
export const takenBy = (handle: string) => taken.get(handle)?.[0]
export async function taking<T>(handle: string, what: "being started" | "being archived", fn: () => Promise<T>): Promise<T> {
  taken.set(handle, [...(taken.get(handle) ?? []), what])
  try {
    return await fn()
  } finally {
    const left = taken.get(handle)!
    left.splice(left.indexOf(what), 1)
    if (!left.length) taken.delete(handle)
  }
}

/** Forget the registry in memory: the next `reg()` reads the file again (a test's restart). */
export function resetRegistry() {
  registry = null
}
