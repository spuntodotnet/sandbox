import { DRIVE_VOL, DRIVE_WS, GIB, JAILED, maxDiskGb, positiveEnv } from "./config"
import { run } from "./host-commands"
import type { Vm, Volume } from "./registry"
import { SandboxError, type VolumeInput } from "./types"
import { DATASET } from "./config"
import { destroyDataset, dev, exists, growTo, mkfs, volsizeOf } from "./zfs"

// ── Volumes (BAC-393) ───────────────────────────────────────────────────────
//
// A box has its system disk and, as the caller chose at its creation, data disks. `vm.volumes`
// absent is every box made before: one implicit `workspace` volume, `ws/<sandboxId>` on /workspace
// (drive `ws`, which the guest's init mounts at /workspace). Present — even `[]` — the box has exactly
// those volumes: none, a single disk. The workspace volume, when asked for, keeps its historical
// dataset; the others are `vol/<sandboxId>/<name>`. They are attached as drives after the root, the
// workspace first, and mounted by the bootstrap (`preambleOf`, through MMDS): never by the init.

export const WORKSPACE = "workspace"
export const volDataset = (sandboxId: string, name: string) => (name === WORKSPACE ? `${DATASET}/ws/${sandboxId}` : `${DATASET}/vol/${sandboxId}/${name}`)
/** What holds a box's volumes but the workspace. */
export const volParent = (sandboxId: string) => `${DATASET}/vol/${sandboxId}`

const NAME = /^[a-z][a-z0-9-]{0,30}$/
const MOUNT = /^\/[A-Za-z0-9._/-]+$/
/** Where a volume may not go: what the guest's init and the kernel own. */
const RESERVED = ["/proc", "/sys", "/dev", "/run", "/.spunto"]
/**
 * A create with no `volumes` makes a box with one disk, the system disk. `SPUNTO_FC_SINGLE_DISK_DEFAULT=0` brings back
 * the implicit 20 GB /workspace of before 0.7, per machine. Neither changes a box that exists.
 */
export const singleDiskDefault = () => process.env.SPUNTO_FC_SINGLE_DISK_DEFAULT !== "0"
export const maxVolumes = () => Math.floor(positiveEnv("SPUNTO_FC_MAX_VOLUMES", 8))

/**
 * What Spunto Cloud has sent with EVERY create since before this field meant anything (the engine ignored it):
 * `volumes: [{ name: "workspace", path: "/workspace" }]` — no `size`. It says "the /workspace as ever", not a
 * volume to size: it is the box from before volumes, the implicit workspace (20 GB, kept by `keepVolumes`).
 * Anything else without a `size` stays a mistake.
 */
export function isLegacyWorkspace(input: unknown) {
  if (!Array.isArray(input) || input.length !== 1) return false
  const v = input[0] as Record<string, unknown> | null
  if (!v || typeof v !== "object" || v.name !== WORKSPACE || v.size !== undefined) return false
  const where = v.mount ?? v.path
  return where === undefined || where === "/workspace"
}

/** `volumes` as asked, checked: `invalid` for a mistake. Undefined stays undefined (the box as before). */
export function checkVolumes(input: unknown): Volume[] | undefined {
  if (input === undefined || input === null) return undefined
  if (isLegacyWorkspace(input)) return undefined
  if (!Array.isArray(input)) throw new SandboxError("volumes must be a list [{ name, size, mount, persist? }]", "invalid")
  if (input.length > maxVolumes()) throw new SandboxError(`at most ${maxVolumes()} volumes`, "invalid")
  if (input.length && !JAILED) throw new SandboxError("volumes need the jailer (SPUNTO_FC_JAILER is off on this machine)", "invalid")
  const max = maxDiskGb().ws
  const seen = new Set<string>()
  const out: Volume[] = []
  for (const raw of input as VolumeInput[]) {
    const v = raw as Partial<VolumeInput> | null
    if (!v || typeof v !== "object") throw new SandboxError("a volume is { name, size, mount, persist? }", "invalid")
    const { name, size, persist = "box" } = v
    // `path` is what Spunto Cloud calls the mount point.
    const mount = v.mount ?? (v as { path?: string }).path
    if (typeof name !== "string" || !NAME.test(name)) throw new SandboxError(`volume name ${JSON.stringify(name)}: a lowercase letter, then letters, digits and dashes (31 at most)`, "invalid")
    if (seen.has(name)) throw new SandboxError(`two volumes named ${name}`, "invalid")
    seen.add(name)
    if (typeof size !== "number" || !Number.isInteger(size) || size < 1 || size > max) throw new SandboxError(`volume ${name}: a size of ${size} GiB: a whole number from 1 to ${max}`, "invalid")
    if (typeof mount !== "string" || !MOUNT.test(mount) || mount.split("/").some((p) => p === ".." || p === ".")) throw new SandboxError(`volume ${name}: mount ${JSON.stringify(mount)} is not an absolute path (letters, digits, . _ - /)`, "invalid")
    const path = mount.replace(/\/+$/, "").replace(/\/{2,}/g, "/")
    if (!path || RESERVED.some((r) => path === r || path.startsWith(`${r}/`))) throw new SandboxError(`volume ${name}: ${mount} cannot be a mount point`, "invalid")
    if (name === WORKSPACE && path !== "/workspace") throw new SandboxError("the volume named workspace is mounted on /workspace", "invalid")
    if (persist !== "box" && persist !== "keep") throw new SandboxError(`volume ${name}: persist is "box" or "keep"`, "invalid")
    if (out.some((o) => o.mount === path)) throw new SandboxError(`two volumes on ${path}`, "invalid")
    out.push({ name, sizeGb: size, mount: path, persist })
  }
  return out
}

/** The drives after the root, in the order Firecracker is given them (vdb, vdc…): the workspace first. */
export function drivesOf(vm: Pick<Vm, "sandboxId" | "volumes">): { id: string; dataset: string; path: string; volume?: Volume }[] {
  if (!vm.volumes) return [{ id: "ws", dataset: volDataset(vm.sandboxId, WORKSPACE), path: DRIVE_WS }]
  const ordered = [...vm.volumes.filter((v) => v.name === WORKSPACE), ...vm.volumes.filter((v) => v.name !== WORKSPACE)]
  let n = 0
  return ordered.map((v) => (v.name === WORKSPACE ? { id: "ws", dataset: volDataset(vm.sandboxId, v.name), path: DRIVE_WS, volume: v } : { id: `vol${n}`, dataset: volDataset(vm.sandboxId, v.name), path: DRIVE_VOL(n++), volume: v }))
}
/** Their host devices, for the jail. */
export const devicesOf = (vm: Pick<Vm, "sandboxId" | "volumes">) => drivesOf(vm).map((d) => ({ ...d, device: dev(d.dataset) }))

/**
 * What runs before the caller's bootstrap (in MMDS, with it): mounts the data volumes, which the
 * init does not know. Busybox's applets only (the image may have no `mount`); idempotent — the init
 * runs the bootstrap again at every new identity and restart. The init mounts the first drive (vdb) on
 * /workspace whatever it holds: a box with no workspace volume lets go of it first. `""` for a box
 * from before volumes, and for none at all.
 */
export function preambleOf(vm: Pick<Vm, "sandboxId" | "volumes">): string {
  if (!vm.volumes?.length) return ""
  const drives = drivesOf(vm)
  const lines = ["# spunto volumes", "(", "B=/.spunto/busybox"]
  if (!vm.volumes.some((v) => v.name === WORKSPACE)) lines.push("$B umount /workspace 2>/dev/null")
  // A parent before what is under it.
  const order = drives.map((d, i) => ({ d, i })).sort((a, b) => a.d.volume!.mount.length - b.d.volume!.mount.length)
  for (const { d, i } of order) {
    const dv = `/dev/vd${String.fromCharCode("b".charCodeAt(0) + i)}`
    const mp = d.volume!.mount
    if (d.volume!.name === WORKSPACE) continue
    lines.push(`$B mountpoint -q '${mp}' 2>/dev/null || { $B mkdir -p '${mp}' && $B mount -t ext4 ${dv} '${mp}'; } || echo "[spunto] volume ${d.volume!.name}: cannot mount ${dv} on ${mp}" > /dev/console`)
  }
  lines.push(")", "")
  return lines.join("\n")
}

/** A volume's disk, made if it is not here yet (a rebuild finds it again), grown to what was asked. */
export async function ensureVolume(dataset: string, sizeGb: number, label: string) {
  if (await exists(dataset)) {
    await growTo(dataset, `${sizeGb}G`)
    return
  }
  await run("zfs", ["create", "-p", "-s", "-V", `${sizeGb}G`, "-o", "volblocksize=16k", dataset])
  await mkfs(dataset, label, ["-m", "0"])
}

/**
 * The volumes a destroy takes. `keepVolumes` (a rebuild) leaves those that said `persist: "keep"` —
 * and the implicit /workspace of a box from before volumes, as ever. Without it, every one goes, and
 * anything left under `vol/<sandboxId>` with them.
 */
export function volumesToDestroy(vm: Pick<Vm, "sandboxId" | "volumes">, keepVolumes: boolean): string[] {
  if (!vm.volumes) return keepVolumes ? [] : [volDataset(vm.sandboxId, WORKSPACE)]
  return vm.volumes.filter((v) => !keepVolumes || v.persist !== "keep").map((v) => volDataset(vm.sandboxId, v.name))
}
export async function destroyVolumes(vm: Pick<Vm, "sandboxId" | "volumes">, keepVolumes: boolean) {
  for (const d of volumesToDestroy(vm, keepVolumes)) await destroyDataset(d, { patient: true })
  if (!keepVolumes) await destroyDataset(volParent(vm.sandboxId), { patient: true })
}


/** A box with no data disk (`volumes: []`): the system disk alone, nothing at `ws/<sandboxId>`. */
export const singleDisk = (vm: { volumes?: readonly unknown[] }) => vm.volumes?.length === 0

/**
 * A box whose only data disk is the volume named `workspace`: the same layout as a box from before volumes
 * (`ws/<sandboxId>` as the first drive), only with a size and a `persist` of its own.
 */
export const workspaceOnly = (vm: { volumes?: readonly { name: string }[] }) => vm.volumes?.length === 1 && vm.volumes[0]!.name === WORKSPACE

/** A volume's part in a template's dataset names (`templates/<ref>-<part>`): the workspace's is the historical `ws`. */
export const tplPart = (name: string) => (name === WORKSPACE ? "ws" : `vol-${name}`)

/**
 * The volumes `snapshotDisks` takes: all of the box's (its implicit workspace, for a box from before),
 * or those named — `root` is always taken and may be named; another name is `invalid`.
 */
export function disksToFreeze(vm: Pick<Vm, "sandboxId" | "volumes">, wanted?: string[]): { name: string; dataset: string }[] {
  const all = (vm.volumes ?? [{ name: WORKSPACE }]).map((v) => ({ name: v.name, dataset: volDataset(vm.sandboxId, v.name) }))
  if (wanted === undefined) return all
  if (!Array.isArray(wanted) || wanted.some((n) => typeof n !== "string")) throw new SandboxError("disks is a list of names (root, or a volume's)", "invalid")
  for (const n of wanted) if (n !== "root" && !all.some((d) => d.name === n)) throw new SandboxError(`no disk named ${n} on this sandbox (root${all.map((d) => `, ${d.name}`).join("")})`, "invalid")
  return all.filter((d) => wanted.includes(d.name))
}

/** The datasets `grow` may name: `root`, and the volumes (a box from before: its `workspace`). */
export const growable = (vm: Pick<Vm, "handle" | "sandboxId" | "volumes">, name: string): string | undefined =>
  name === "root" ? `${DATASET}/vms/${vm.handle}-root` : (vm.volumes ?? [{ name: WORKSPACE }]).some((v) => v.name === name) ? volDataset(vm.sandboxId, name) : undefined

/** The dataset of the disk to grow to `gb`, all that can be said against it said: no such disk, a size out of bounds, a shrink. */
export async function diskToGrow(vm: Pick<Vm, "handle" | "sandboxId" | "volumes">, disk: string, gb: number): Promise<string> {
  const dataset = growable(vm, disk)
  if (!dataset) throw new SandboxError(`no disk named ${disk} on this sandbox (root${(vm.volumes ?? [{ name: WORKSPACE }]).map((v) => `, ${v.name}`).join("")})`, "invalid")
  const max = disk === "root" ? maxDiskGb().root : maxDiskGb().ws
  if (!Number.isInteger(gb) || gb < 1 || gb > max) throw new SandboxError(`a disk of ${gb} GB: between 1 and ${max} GB`, "invalid")
  if ((await volsizeOf(dataset)) > gb * GIB) throw new SandboxError(`${disk} is larger than ${gb} GB already: disks only grow`, "invalid")
  return dataset
}
