import { rmSync } from "node:fs"
import { join } from "node:path"
import { SandboxError, type CreateInput } from "./types"
import { STATE, WS_SIZE, rootSizeOf } from "./config"
import { ms, run } from "./host-commands"
import { ensureImage } from "./images"
import { handleOf } from "./archive"
import { destroyMem, inMem, memDir } from "./memory"
import { releasing, removeNet } from "./network"
import { leave } from "./pause-queue"
import { hasten } from "./throttle"
import { Build, Snapshot, Template, Vm, reg, save, serial } from "./registry"
import { cleanShutdown, copyIn, readyTemplateOf, sameKernel, vmDir } from "./snapshots"
import { coldBoot, loadSnapshot, stopVmm } from "./vmm"
import { isImport } from "./transfers"
import { destroyDataset, ds, exists, growTo, held, mkfs, waitDev } from "./zfs"
import { annotate, mark, stepOf } from "./trace"
import { forgetUpdates } from "./update"
import { WORKSPACE, destroyVolumes, ensureVolume, tplPart, volumesToDestroy, volDataset, volParent } from "./volumes"

// ── Creation ────────────────────────────────────────────────────────────────

/** A copy runs its source's machine: the template's `resources`, under what the create asked for. */
function inheritResources(vm: Vm, template: Template) {
  const merged = { ...template.resources, ...vm.resources }
  if (Object.keys(merged).length) vm.resources = merged
}

/** A box's data disks as it asked for them: the implicit /workspace of a box from before volumes, or its `volumes`. */
async function ensureDisks(vm: Vm) {
  if (!vm.volumes) return ensureWorkspace(ds.ws(vm.sandboxId))
  for (const v of vm.volumes) await ensureVolume(volDataset(vm.sandboxId, v.name), v.sizeGb, v.name)
}

/** A fresh /workspace, unless the sandbox already has one (a rebuild keeps it). */
export async function ensureWorkspace(ws: string) {
  if (await exists(ws)) return
  await run("zfs", ["create", "-p", "-s", "-V", WS_SIZE, "-o", "volblocksize=16k", ws])
  await mkfs(ws, "workspace", ["-m", "0"])
}

/**
 * What a box starts from, checked against the disk. Only one still being made is refused. One this
 * machine does not know, one that failed, or one whose datasets are gone (cleaned up by hand) is
 * passed over — every time, not only the first — and the box boots the plain image: the recipe
 * runs in place, slower, instead of a `zfs clone … dataset does not exist` and a box in error.
 */
export const sourceOf = stepOf("engine.source", (from: string | undefined) => (from ? { "sandbox.from": from } : undefined))(async function sourceOf(from: string | undefined): Promise<{ template?: Template; build?: Build }> {
  if (!from) return {}
  // A fork's memory may still be being copied: its copy waits for it. A copy that cannot be made
  // is an error — never the plain image in its place, which is not what was asked.
  if (from.startsWith("frk-")) {
    const fork = await readyTemplateOf(from)
    if (!fork) throw new SandboxError(`no fork ${from} on this machine`, "invalid")
    if (fork.state !== "ready") throw new SandboxError(`the fork ${from} could not be made: ${fork.error ?? fork.state}`)
    if (!(await exists(fork.disks!.root)) || (fork.disks!.ws && !(await exists(fork.disks!.ws)))) throw new SandboxError(`the fork ${from} lost its disks`)
    return { template: fork }
  }
  const template = reg().templates[from]
  const build = reg().builds[from]
  if (template?.state === "pending") throw new SandboxError(`template ${from} is not ready`, "invalid")
  if (build?.state === "running") throw new SandboxError(`build ${from} is not ready`, "invalid")
  if (template?.state === "ready") {
    if (await exists(`${ds.tpl(from, "root")}@ready`)) return { template }
    template.state = "error"
    template.error = "its disks are gone from this machine"
    save()
  } else if (build?.state === "ready") {
    // Before the first await: the pruning looks at it right before it destroys.
    build.usedAt = new Date().toISOString()
    save()
    if (await exists(`${ds.build(from)}@ready`)) return { build }
    build.state = "failed"
    build.error = "its disk is gone from this machine"
    save()
  }
  // An import is somebody's data, as a fork is: never the plain image in its place.
  if (isImport(from)) throw new SandboxError(template ? `the import ${from} cannot be used: ${template.error}` : `no import ${from} on this machine`, "not_found")
  const why = template?.error ?? build?.error ?? "unknown on this machine"
  console.warn(`[firecracker] ${from}: ${why} — booting the image instead`)
  return {}
})

/** `cloned`: called once nothing of a template is needed any more, its disks cloned. */
export async function createInBackground(vm: Vm, input: CreateInput, cloned: () => void = () => {}) {
  // Each step `describe` shows is an event on the boot's trace too (`machine.step` of the platform's).
  const progress = (step: string) => {
    vm.step = step
    mark(step, { "sandbox.step": step })
    save()
  }
  const t0 = performance.now()
  // A destroy that came in while this was queued wins: it runs right after, on nothing.
  if (vm.state !== "creating") return
  try {
    const ws = ds.ws(vm.sandboxId)
    const { template, build } = await sourceOf(input.from)
    if (!template && !build) vm.from = undefined
    annotate({ "sandbox.source": template ? `template:${template.kind ?? "prebuild"}` : build ? "build" : "image" })
    // What a failed destroy left under this handle.
    await destroyDataset(ds.root(vm.handle))

    if (template?.kind === "fork") {
      // The source's disks as they were at the freeze, and its RAM — this copy's own from now on.
      progress("cloning the source's disks")
      // A fork of a box with no data disk has none: the copy is one too.
      if (template.volumes) vm.volumes = template.volumes
      if (template.disks!.ws) await destroyDataset(ws)
      await run("zfs", ["clone", template.disks!.root, ds.root(vm.handle)])
      if (template.disks!.ws) await run("zfs", ["clone", template.disks!.ws, ws])
      await waitDev(ds.root(vm.handle))
      if (template.disks!.ws) await waitDev(ws)
      vm.size = template.size
      inheritResources(vm, template)
      await growTo(ds.root(vm.handle), rootSizeOf(vm))
      if (sameKernel(template)) {
        // Its memory dataset — a clone of the source's base, made by the freeze — becomes this
        // box's own: a rename. A fork from before the datasets (a restart in between) is copied in.
        let dir: string
        if (inMem(template.mem)) {
          await destroyMem(vm.handle, { wait: true })
          await run("zfs", ["rename", ds.mem(template.ref), ds.mem(vm.handle)])
          dir = memDir(vm.handle)
        } else dir = await copyIn(vm.handle, template.mem)
        delete reg().templates[template.ref]
        rmSync(join(STATE, "templates", template.ref), { recursive: true, force: true })
        const own: Snapshot = { vmstate: join(dir, "vmstate"), mem: join(dir, "mem"), own: true, loadable: true, kernel: template.kernel, at: template.createdAt }
        progress("loading the source's memory")
        // A new identity, the same processes: the init hands the agent its new token (§ 4.10).
        await loadSnapshot(vm, own, { reidentify: true })
        // Its base from now on, as for a box loaded from its own RAM: its first stop is a Diff.
        // Until 2026-10-11 it was never recorded, and that stop was a Full — 16 GB in 228 s for an
        // xlarge. Recorded only once loaded (`loadSnapshot` consumed it): a load that failed must
        // not leave the source's RAM, and its identity, loadable in this box.
        vm.snapshot = own
      } else {
        // The source ran another kernel: its disks, booted. Its RAM is of no use to this box — it
        // goes now, with the snapshot of the source's base it held, rather than at its first stop.
        await destroyMem(template.ref).catch(() => {})
        await run("zfs", ["destroy", `${ds.mem(template.handle)}@${template.ref}`]).catch(() => {})
        delete reg().templates[template.ref]
        rmSync(join(STATE, "templates", template.ref), { recursive: true, force: true })
        progress("booting (the source ran another kernel)")
        await coldBoot(vm)
      }
    } else if (template) {
      // A box from before volumes keeps its single /workspace; a template of a box with volumes gives its box
      // those volumes, cloned where it holds a copy, made empty where not.
      if (template.volumes) vm.volumes = template.volumes
      const keepWs = vm.volumes ? false : await exists(ws) // a rebuild from a template: the kept /workspace wins over RAM
      progress("cloning the template's disks")
      await run("zfs", ["clone", `${ds.tpl(template.ref, "root")}@ready`, ds.root(vm.handle)])
      if (vm.volumes) {
        for (const v of vm.volumes) {
          const dataset = volDataset(vm.sandboxId, v.name)
          // Already here (a rebuild with `persist: "keep"`): that one wins, as for /workspace.
          if (await exists(dataset)) await growTo(dataset, `${v.sizeGb}G`)
          else if (template.volumeDisks?.includes(v.name)) {
            await run("zfs", ["clone", "-p", `${ds.tpl(template.ref, tplPart(v.name))}@ready`, dataset])
            await waitDev(dataset)
            await growTo(dataset, `${v.sizeGb}G`)
          } else await ensureVolume(dataset, v.sizeGb, v.name)
        }
      } else if (template.volumeDisks && !template.volumeDisks.includes("workspace")) {
        // Its workspace was left out of the snapshot: a new one.
        await ensureWorkspace(ws)
        await waitDev(ws)
      } else {
        if (!keepWs) await run("zfs", ["clone", `${ds.tpl(template.ref, "ws")}@ready`, ws])
        await waitDev(ws)
      }
      cloned()
      await waitDev(ds.root(vm.handle))
      vm.size = template.size
      inheritResources(vm, template)
      await growTo(ds.root(vm.handle), rootSizeOf(vm))
      if (keepWs || template.kind === "disks" || !sameKernel(template)) {
        // Disks only, or a template under another kernel: its disks, booted on the current one.
        progress("booting")
        await coldBoot(vm)
      } else {
        progress("loading the template's memory")
        // A member's model keeps its processes (code-server, services): the agent takes the new
        // identity in place. A prebuild has nobody's processes: its bootstrap starts over.
        await loadSnapshot(vm, { vmstate: template.vmstate, mem: template.mem, own: false, loadable: true, kernel: template.kernel, at: template.createdAt }, { reidentify: template.kind === "user" })
      }
    } else if (build) {
      // The build's disk, the recipe done on it: a boot, and the agent goes straight to the worker script.
      progress("cloning the build's disk")
      await run("zfs", ["clone", `${ds.build(build.ref)}@ready`, ds.root(vm.handle)])
      await growTo(ds.root(vm.handle), rootSizeOf(vm))
      await ensureDisks(vm)
      await waitDev(ds.root(vm.handle))
      progress("booting")
      await coldBoot(vm)
    } else {
      progress("preparing the image")
      vm.imageId = await ensureImage(input.image, progress, input.registryAuth)
      progress("creating disks")
      await run("zfs", ["clone", `${ds.image(vm.imageId)}@ready`, ds.root(vm.handle)])
      await growTo(ds.root(vm.handle), rootSizeOf(vm))
      await ensureDisks(vm)
      await waitDev(ds.root(vm.handle))
      progress("booting")
      await coldBoot(vm)
    }
    // Not over a destroy that started meanwhile: it must stay visible until the disks are gone.
    if (vm.state === "creating") vm.state = "running"
    vm.step = undefined
    vm.timings = { ...vm.timings, createMs: ms(t0) }
    save()
    console.log(`[firecracker] ${vm.handle} running in ${ms(t0)} ms${vm.from ? ` (from ${vm.from})` : ""}`)
  } catch (err) {
    if (vm.state === "creating") vm.state = "error"
    vm.error = err instanceof Error ? err.message : String(err)
    save()
    console.error(`[firecracker] create ${vm.handle} failed:`, err)
    // What it started goes now, not at the box's next create: nothing will use it. Its network stays its own, in the
    // registry, until `removeVm`.
    if (vm.state === "error") await stopVmm(vm.handle).catch(() => {})
  }
}

// ── Removal ─────────────────────────────────────────────────────────────────

/**
 * The snapshots these datasets are clones of that are of no more use once they are gone: a fork's (`@frk-…`), and a disks
 * copy's (`@dsk-…`) once it is deleted — its delete could not drop them, boxes made from it still needed them.
 */
export async function forkOrigins(datasets: string[]) {
  const out: string[] = []
  for (const d of datasets) {
    const origin = (await run("zfs", ["get", "-H", "-o", "value", "origin", d]).catch(() => "")).trim()
    const copy = /@(dsk-.+)$/.exec(origin)?.[1]
    if (/@frk-/.test(origin) || (copy && !reg().templates[copy])) out.push(origin)
  }
  return out
}

/**
 * A box whose destroy failed stays `destroying` with its error (it says why), and its disks with it. Until the next
 * start of the daemon nothing took it up again: 40 GB of root and 20 of workspace stayed for hours behind a zvol that
 * was only busy for a moment (2026-12-21). One whose destroy is going on has no error (`removeVm` clears it).
 */
export async function sweepDestroying() {
  for (const vm of Object.values(reg().vms)) {
    if (vm.state !== "destroying" || !vm.error) continue
    console.log(`[firecracker] ${vm.handle}: destroy failed before (${vm.error.slice(0, 120)}): trying again`)
    await removeVm(vm, vm.keepVolumes === true).catch((err) => console.error(`[firecracker] destroy ${vm.handle}:`, err instanceof Error ? err.message : err))
  }
}

/**
 * Tear a box down. It stays in the registry as `destroying` until its disks are gone — a failure
 * shows as an error rather than a box that is simply "missing" while its zvols stay behind (seen:
 * a zvol still busy right after its VMM exited). A rebuild's create takes the same handle meanwhile:
 * `serial` makes it wait, and the entry is only dropped if it is still this box's.
 */
export function removeVm(vm: Vm, keepVolumes: boolean): Promise<void> {
  const handle = vm.handle
  vm.state = "destroying"
  vm.error = undefined
  vm.keepVolumes = keepVolumes
  releasing.add(vm.net)
  save()
  // Its pause, if it still waits for its turn, holds the lock below.
  leave(handle)
  // A rebuild waits for it, whoever asked for one with it.
  if (keepVolumes) void hasten(handle)
  return serial(handle, async () => {
    try {
      // A rebuild keeps /workspace: it must hold what the box last wrote.
      if (keepVolumes) await cleanShutdown(vm)
      await stopVmm(handle)
      await removeNet(vm)
      // A copy's disks and memory are clones of its source's `@frk-…` snapshots: those go with the last copy.
      const origins = await forkOrigins([ds.root(handle), ds.mem(handle), ...volumesToDestroy(vm, keepVolumes)])
      await destroyDataset(ds.root(handle), { patient: true })
      // A rebuild keeps what is `persist: "keep"` (and a box from before volumes its /workspace).
      await destroyVolumes(vm, keepVolumes)
      // A template made from it has a clone of its memory: promoted, it keeps those blocks.
      await destroyMem(handle)
      for (const o of origins) await run("zfs", ["destroy", o]).catch(() => {})
      // A memory file from before the datasets.
      rmSync(vmDir(handle), { recursive: true, force: true })
      if (reg().vms[handle] === vm) {
        forgetUpdates(vm)
        delete reg().vms[handle]
      }
    } catch (err) {
      vm.error = `destroy failed: ${err instanceof Error ? err.message : String(err)}`
      throw err
    } finally {
      releasing.delete(vm.net)
      save()
    }
  })
}

/**
 * The volumes of a box that is no longer here: a rebuild's destroy kept them, its create never came (refused, the pool
 * full), and its owner now deletes it for good. Nothing else would ever find them. Behind whatever runs on that box,
 * and nothing is touched once a box has that id again. A `zfs` that cannot answer throws: "ok" would leave them.
 */
export function removeLeftVolumes(sandboxId: string): Promise<void> {
  const handle = handleOf(sandboxId)
  return serial(handle, async () => {
    if (!/^[\w.:-]+$/.test(sandboxId) || Object.values(reg().vms).some((vm) => vm.sandboxId === sandboxId)) return
    const [ws, parent] = [volDataset(sandboxId, WORKSPACE), volParent(sandboxId)]
    const left = (await held(ws)) ? [ws] : []
    // Each volume before what holds them: a snapshot's clone may need its blocks (`destroyDataset` hands them over).
    if (await held(parent)) left.push(...(await run("zfs", ["list", "-H", "-o", "name", "-t", "volume", "-r", parent])).split("\n").map((l) => l.trim()).filter(Boolean), parent)
    if (!left.length) return
    console.log(`[firecracker] ${handle}: no box any more, destroyed for good: ${left.join(", ")} go`)
    const origins = await forkOrigins(left)
    for (const d of left) await destroyDataset(d, { patient: true })
    for (const o of origins) await run("zfs", ["destroy", o]).catch(() => {})
  })
}
