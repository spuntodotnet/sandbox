import { kernelId } from "./host"
import { spawn as spawnChild } from "node:child_process"
import { rmSync, statSync } from "node:fs"
import { join } from "node:path"

import { compressAndUpload, humanBytes } from "./artifact"
import { SandboxError, type CompactVm, type Engine, type ExportStatus, type SetBootstrapResult } from "./types"
import { assertMemoryRoom } from "./admission"
import { oomScoreOf, setOomScore } from "./oom-priority"
import { archiveVm, handleOf, restoreVm } from "./archive"
import { buildDir, buildLogs, buildRefOf, buildRuns, builderOf, deleted, exited, exportsByRef, readBuildLog, startBuild } from "./builds"
import { GIB, GUEST_KERNEL, SIZES, STATE, checkResources, bytesOf, resourceLimits, rootSizeFor, rootSizeOf, sizeOf, specOf } from "./config"
import { ensureHost } from "./host"
import { ms, run } from "./host-commands"
import { checkRegistryAuth } from "./images"
import { addLabels } from "./labels"
import { createInBackground, removeLeftVolumes, removeVm } from "./lifecycle"
import { destroyMem } from "./memory"
import { freeNet, netOf } from "./network"
import { Build, Vm, reg, save, serial, taking, vmOf } from "./registry"
import { canLoad, cleanShutdown, finishStop, freezeDisks, freezeTemplate, giveUpPause, sameKernel } from "./snapshots"
import { asyncTrace, background, detached, op, type Outcome } from "./trace"
import { assertStarts, bootLate, bootWith, isDry, nextOf, pendingOf, restartOf, restartVm, sizesOf, updateVm, updateView } from "./update"
import { boxUsage } from "./usage"
import { clearDisks, clonesMade, dropReady, exportTemplate, holdTemplate, importDetail, importTemplate, isImport, leavingTemplates, readyOf, settleTransfers, stopTransfers, templateDisks, templateExportStatus } from "./transfers"
import { sender } from "./transfer-io"
import { bootExtraOf, bootstrapFor, fc, loadSnapshot, refreshDrives, settleIfDead, stopVmm, unitActive, unitOf } from "./vmm"
import { hasten, limitScratch } from "./throttle"
import { checkVolumes, singleDisk, singleDiskDefault, workspaceOnly, diskToGrow, tplPart, volParent } from "./volumes"
import { assertPoolRoom, destroyDataset, ds, exists, growTo, held } from "./zfs"

/**
 * `resources` checked against the machine's bounds, and against what the box loads: a RAM (a template
 * with memory, a fork) fixes the guest's CPUs and memory — only its system disk may differ.
 */
function resourcesFor(raw: unknown, from?: string) {
  const resources = checkResources(raw)
  const tpl = from ? reg().templates[from] : undefined
  if (resources && tpl && tpl.kind !== "disks" && (resources.cpus != null || resources.memoryMib != null))
    throw new SandboxError(`resources.cpus and memoryMib cannot differ for a box that loads the memory of ${from}: its guest has its own`, "invalid")
  return resources
}
/** The RAM a create announces: what it asked for, else (a copy) its source's, else its size's. */
const memoryOf = (resources: { memoryMib?: number } | undefined, from?: string) => resources?.memoryMib ?? (from ? specOf({ size: reg().templates[from]?.size ?? "small", resources: reg().templates[from]?.resources }).memMib : undefined)
/**
 * A template whose disks a create is about to clone: not one being deleted, nor an import that is not there, whole — its
 * caller wants those data.
 */
function assertSource(from?: string) {
  const tpl = from ? reg().templates[from] : undefined
  // A restoration asked too late, or of another machine: an empty box would look like the one that was sent.
  if (isImport(from) && tpl?.state !== "ready" && !leavingTemplates.has(from!))
    throw new SandboxError(tpl?.state === "error" ? `the import ${from} failed: ${tpl.error}` : tpl ? `the import ${from} is not ready` : `no import ${from} on this machine`, "not_found")
  if (!tpl) return
  if (leavingTemplates.has(tpl.ref)) throw new SandboxError(`template ${tpl.ref} is being deleted`, "invalid")
}
const resourceAttrs = (r: unknown) => {
  const x = (r && typeof r === "object" ? r : {}) as Record<string, unknown>
  return { ...(x.cpus != null ? { "sandbox.cpus": Number(x.cpus) } : {}), ...(x.memoryMib != null ? { "sandbox.memory_mib": Number(x.memoryMib) } : {}), ...(x.diskGb != null ? { "sandbox.disk_gb": Number(x.diskGb) } : {}) }
}

/**
 * The same create again (the platform retries one whose answer it did not get: a daemon restarting, a call out of
 * time): true, the box is made or being made. Another one under the same handle is refused: answered as done, its
 * caller would take the box there is for the image it asked.
 */
function madeAlready(handle: string, input: { image: string; previousHandle?: string }): boolean {
  const vm = reg().vms[handle]
  if (!vm || vm.state === "error" || vm.state === "destroying") return false
  if (input.previousHandle) throw new SandboxError(`${handle} already exists`, "invalid")
  if (vm.image !== input.image) throw new SandboxError(`${handle} already exists, made from ${vm.image}: destroy it first`, "invalid")
  return true
}

/** What `volumes` asks of a create: checked, and not with a template (its disks are its own). */
async function volumesFor(input: { sandboxId: string; volumes?: unknown; from?: string }) {
  const { from } = input
  const volumes = checkVolumes(input.volumes)
  const copy = !!from && (!!reg().templates[from] || from.startsWith("frk-"))
  if (volumes && copy) throw new SandboxError("volumes cannot be combined with a template or a fork (`from`): their disks are their own", "invalid")
  if (volumes || input.volumes !== undefined) return volumes
  // `volumes` absent: the system disk alone. But a /workspace this machine holds for this box (a rebuild, a rollback:
  // a service's volume) is taken back, and a copy has the disks its template says.
  if (singleDiskDefault() && !copy && !(await held(ds.ws(input.sandboxId)))) return []
  return undefined
}
/** A create that takes back a data disk already on this machine (a rollback, a rebuild) is no new allocation. */
const hasDisksHere = async (sandboxId: string, volumes?: { name: string }[]) =>
  volumes ? (volumes.length > 0 && ((await exists(volParent(sandboxId))) || (volumes.some((v) => v.name === "workspace") && (await exists(ds.ws(sandboxId)))))) : exists(ds.ws(sandboxId))
/**
 * Boxes with other data volumes than /workspace do not snapshot, fork or archive yet: a clear refusal, not
 * a zfs error on a disk that is not there. A box with the system disk alone (`volumes: []`), and one whose only
 * volume is `workspace` (the layout of a box from before volumes), do: nothing else to copy.
 */
function assertLegacyDisks(vm: { volumes?: { name: string }[]; handle: string }, what: string) {
  if (vm.volumes?.length && !workspaceOnly(vm)) throw new SandboxError(`${what} is not available for a sandbox made with volumes yet`, "invalid")
}

export const engine: Engine = {

  checkRoom(input) {
    const handle = handleOf(input.sandboxId)
    return op("checkRoom", { "sandbox.id": input.sandboxId, "sandbox.handle": handle }, async () => {
      await ensureHost()
      const size = sizeOf(input.size).id
      const resources = resourcesFor(input.resources, input.from)
      const volumes = await volumesFor(input)
      await assertPoolRoom({ reuse: await hasDisksHere(input.sandboxId, volumes) })
      await assertMemoryRoom((input.from && reg().templates[input.from]?.size) || size, handle, memoryOf(resources, input.from), { labels: input.labels, returns: input.replaces === true })
      return { ok: true as const }
    })
  },

  create(input) {
    const handle = handleOf(input.sandboxId)
    const about = { "sandbox.id": input.sandboxId, "sandbox.handle": handle, "sandbox.image": input.image, ...(input.size ? { "sandbox.size": input.size } : {}), ...resourceAttrs(input.resources), ...(Array.isArray(input.volumes) ? { "sandbox.volumes": input.volumes.length } : {}), ...(input.from ? { "sandbox.from": input.from } : {}) }
    return op("create", about, async (span) => {
      await ensureHost()
      if (madeAlready(handle, input)) {
        span.setAttribute("sandbox.create.repeated", true)
        return { handle }
      }
      // Checked now, the caller's mistake its answer; used in the background, kept nowhere (not in `vm`).
      const registryAuth = checkRegistryAuth(input.image, input.registryAuth)
      const size = sizeOf(input.size).id
      const resources = resourcesFor(input.resources, input.from)
      const volumes = await volumesFor(input)
      // A /workspace already here (a rollback, a rebuild) is no new allocation: see `assertPoolRoom`.
      await assertPoolRoom({ reuse: await hasDisksHere(input.sandboxId, volumes) })
      // A copy takes the size of what it is a copy of.
      await assertMemoryRoom((input.from && reg().templates[input.from]?.size) || size, handle, memoryOf(resources, input.from), { labels: input.labels, returns: input.replaces === true })
      // Again, after all that was awaited: another create of this box may have come through meanwhile. Two in the
      // registry's one place left the first's VMM running, known to nobody, on the disk the second wanted ("dataset is
      // busy") and on a network then given to another box (2026-12-30). Nothing is awaited from here to `save()`.
      if (madeAlready(handle, input)) {
        span.setAttribute("sandbox.create.repeated", true)
        return { handle }
      }
      assertSource(input.from)
      const existing = reg().vms[handle]
      if (existing?.state === "error") detached(() => void removeVm(existing, true).catch(() => {}))
      // Behind a destroy still running (a rebuild): `serial` below waits for it, disks and network.
      const vm: Vm = {
        handle,
        sandboxId: input.sandboxId,
        name: input.name,
        size,
        ...(resources ? { resources } : {}),
        ...(volumes ? { volumes } : {}),
        image: input.image,
        net: freeNet(),
        env: input.env,
        ...(input.labels ? { labels: input.labels } : {}),
        bootstrap: input.bootstrap,
        state: "creating",
        step: "queued",
        from: input.from,
        createdAt: new Date().toISOString(),
      }
      reg().vms[handle] = vm
      save()
      // Said before the answer: its caller may delete the template as soon as it has it.
      const cloned = input.from && reg().templates[input.from]?.kind === "disks" ? holdTemplate(input.from) : () => {}
      // Fire and forget: an image can take minutes, the platform's budget is 10 s. In a trace of its own.
      const boot = background("sandbox.boot", { ...about, "sandbox.size": size })
      void serial(handle, () => boot.run(() => createInBackground(vm, { ...input, registryAuth }, cloned), () => bootOutcome(vm)).finally(cloned))
      // A `from` this machine does not have (its build was cleaned up by hand, the machine replaced):
      // the box boots the image, and the platform hears it — its build or model is lost, not ready.
      const known = !input.from || !!reg().templates[input.from] || !!reg().builds[input.from]
      return { handle, ...(known ? {} : { ignoredFrom: `${input.from} is not on this machine` }), ...asyncTrace(boot.traceId) }
    })
  },

  start({ handle, labels }) {
    return taking(handle, "being started", () => op("start", { "sandbox.handle": handle }, async (span) => {
      await ensureHost()
      // Still waiting for its turn to be paused: it never stopped. Before the lock, which its pause holds until then.
      const given = giveUpPause(reg().vms[handle])
      // Or its RAM is being written: that goes to its end, at full speed now that it is waited for.
      if (!given) await hasten(handle)
      await serial(handle, async () => {
        const vm = vmOf(handle)
        const before = oomScoreOf(vm)
        if (addLabels(vm, labels)) save()
        if (vm.state === "running" && (await unitActive(handle))) {
          const score = oomScoreOf(vm)
          if (score !== before) await setOomScore(unitOf(handle), score).catch((err) => console.warn(`[firecracker] ${handle}: OOM priority not set (${err instanceof Error ? err.message : err})`))
          // It could not be let go: its pause is taken up again, rather than a box said `running` that is not.
          if (given) await letRun(vm).catch((err) => {
            vm.state = "stopping"
            vm.stopKind = "pause"
            save()
            finishLater(vm, "sandbox.pause")
            throw err
          })
          return
        }
        if (vm.state === "archived") throw new SandboxError("this sandbox is archived: restore it first", "invalid")
        if (vm.state === "creating") throw new SandboxError("still being created", "invalid")
        if (vm.state === "destroying") throw new SandboxError("being destroyed", "invalid")
        const t0 = performance.now()
        await stopVmm(handle) // a process left over (the daemon died mid-operation)
        // The panic's pause went with that process: left here, the next look would take the new one for paused.
        vm.frozenAt = undefined
        // What an update left waiting goes with a boot, never with a RAM: that one only loads as the box was.
        // Read once: an update that comes from here on was not looked at, and waits for the next boot.
        const waiting = pendingOf(vm)
        const next = canLoad(vm.snapshot) && sameKernel(vm.snapshot!) ? vm : nextOf(vm)
        // After it: a leftover VMM of this very box would count against it.
        await assertStarts(vm, next)
        // A box made before system disks went by size (§ 4.12) still has 10 GB: grown to its size's
        // now (sparse, never shrunk) — its ext4 follows at the agent's hello (§ 16).
        // Not a reason to refuse the start (the box boots on the disk it has): said, and on.
        await growTo(ds.root(handle), rootSizeOf(next)).then(
          (grew) => grew && console.log(`[firecracker] ${handle}: system disk grown to ${rootSizeOf(next)}`),
          (err) => console.warn(`[firecracker] ${handle}: system disk not grown to ${rootSizeOf(next)} (${err instanceof Error ? err.message : err}) — started on the one it has`),
        )
        let how = "booted from disk"
        if (canLoad(vm.snapshot) && !sameKernel(vm.snapshot!)) {
          // The machine has a new kernel: this RAM would keep the old one running. Loaded once more
          // to shut down cleanly (what its page cache holds reaches the disk), then a boot on the new.
          await cleanShutdown(vm, 6_000)
          how = "kernel changed: shut down, booted from disk"
        } else if (canLoad(vm.snapshot)) {
          try {
            await loadSnapshot(vm, vm.snapshot!)
            how = "RAM loaded"
          } catch (err) {
            // A RAM this Firecracker no longer loads (a new version, a damaged file): the disk boots,
            // its journal replayed — the box comes back without its processes rather than not at all.
            console.warn(`[firecracker] ${handle}: its RAM did not load (${err instanceof Error ? err.message : err})`)
            await stopVmm(handle)
            how = "RAM unloadable, booted from disk"
          }
        }
        if (how === "RAM loaded") vm.timings = { ...vm.timings, startWarmMs: ms(t0) }
        else {
          vm.snapshot = undefined
          // Its room was asked for the memory it was to load into.
          await (next === vm ? bootLate(vm) : bootWith(vm, waiting))
          vm.timings = { ...vm.timings, startColdMs: ms(t0) }
        }
        vm.state = "running"
        vm.error = undefined
        vm.stoppedWhy = undefined
        vm.died = undefined
        save()
        span.setAttribute("sandbox.start.how", how)
        console.log(`[firecracker] ${handle} started in ${ms(t0)} ms (${how})`)
      })
    }))
  },

  // Both answer at once and finish on their own: writing the RAM, or a guest shutting down, takes
  // seconds — longer than the platform's budget. `describe` says `transition` until done.
  stop({ handle }) {
    return op("stop", { "sandbox.handle": handle }, async () => {
      const vm = vmOf(handle)
      // Being restarted: it ends stopped, whichever half that is in, and what it was restarted for waits for its next start.
      const restart = restartOf(vm)
      if (restart) {
        restart.thenStop = true
        save()
        return {}
      }
      await settleIfDead(vm)
      // Killed: already down — a stop asked for says it is just stopped now, no more an error.
      if (vm.died) {
        vm.died = undefined
        save()
        return {}
      }
      // Waiting for its turn to be paused: it is stopped instead, without waiting.
      giveUpPause(vm)
      // A paused box too: its RAM is dropped (the disk brought up to date first, `cleanShutdown`).
      const paused = vm.state === "stopped" && canLoad(vm.snapshot)
      if (vm.state !== "running" && !paused) return {}
      vm.state = "stopping"
      vm.stopKind = "stop"
      vm.stoppedWhy = undefined
      save()
      return finishLater(vm, "sandbox.stop")
    })
  },

  pause({ handle }) {
    return op("pause", { "sandbox.handle": handle }, async () => {
      const vm = vmOf(handle)
      if (vm.state === "stopping") throw new SandboxError(`already ${restartOf(vm) ? "restarting" : vm.stopKind === "stop" ? "stopping" : "pausing"}`, "invalid")
      // Its VMM gone (now, or found so since): no RAM left to keep — down already, nothing to pause.
      if ((await settleIfDead(vm)) || (vm.state === "stopped" && (vm.died || vm.stoppedWhy))) return {}
      if (vm.state !== "running") throw new SandboxError(`cannot pause a sandbox that is ${vm.state}`, "invalid")
      vm.state = "stopping"
      vm.stopKind = "pause"
      save()
      return finishLater(vm, "sandbox.pause")
    })
  },

  restart({ handle, dropMemory, dryRun }) {
    return op("restart", { "sandbox.handle": handle, "sandbox.drop_memory": dropMemory === true, ...(dryRun ? { "sandbox.dry_run": true } : {}) }, async () => {
      await ensureHost()
      const done = await restartVm(handle, dropMemory === true, isDry(dryRun))
      if (done !== "start") return done
      await engine.start({ handle })
      return { restarting: false }
    })
  },

  update(input) {
    const about = { "sandbox.handle": input.handle, "sandbox.update.apply": String(input.apply), ...(input.dryRun ? { "sandbox.dry_run": true } : {}), ...(input.size ? { "sandbox.size": String(input.size) } : {}), ...resourceAttrs(input.resources), ...(input.env && typeof input.env === "object" ? { "sandbox.update.env": Object.keys(input.env).join(",") } : {}) }
    return op("update", about, async () => {
      await ensureHost()
      return updateVm(input)
    })
  },

  // Within the platform's budget nearly always: its steps are in the caller's trace (those of one
  // that outlives the answer too, under a span that has ended — `engine.destroy.pending`).
  destroy({ handle, sandboxId, keepVolumes }) {
    return op("destroy", { "sandbox.handle": handle, "sandbox.keep_volumes": keepVolumes === true }, async (span) => {
      const vm = reg().vms[handle]
      // No box: what an earlier destroy kept for a rebuild that never came goes too, when the caller names its box and
      // asks to keep nothing. Both must say the same box: a volume is never taken on a handle alone.
      if (!vm && (keepVolumes || !sandboxId || handle !== handleOf(sandboxId))) return
      const removal = vm ? removeVm(vm, keepVolumes === true) : removeLeftVolumes(sandboxId!)
      // Within the platform's 10 s budget, whatever the guest takes to shut down; then on its own.
      const outcome = await Promise.race([removal.then(() => "done" as const), new Promise<"pending">((r) => setTimeout(() => r("pending"), 6_000))])
      if (outcome === "pending") {
        span.setAttribute("engine.destroy.pending", true)
        removal.catch((err) => console.error(`[firecracker] destroy ${handle} failed after answering:`, err))
      }
    })
  },

  setBootExtra({ handle, script }) {
    return op("setBootExtra", { "sandbox.handle": handle }, async () => {
      const vm = vmOf(handle)
      if (vm.state === "destroying") throw new SandboxError("being destroyed", "invalid")
      const extra = bootExtraOf(vm, script)
      bootExtraOf(nextOf(vm), script)
      if (extra) vm.bootExtra = extra
      else delete vm.bootExtra
      save()
      const bytes = Buffer.byteLength(extra ?? "")
      console.log(`[firecracker] ${handle}: ${extra ? `boot extra set (${bytes} bytes), run from its next cold boot on` : "no boot extra any more"}`)
      return { bytes }
    })
  },

  setBootstrap(input) {
    const { handle, starts } = input
    return op("setBootstrap", { "sandbox.handle": handle, "sandbox.bootstrap.original": input.original === true }, async () => {
      if ((input.original === true) === (input.bootstrap !== undefined)) throw new SandboxError("give either `bootstrap` or `original: true`", "invalid")
      if (starts !== undefined ? !Number.isInteger(starts) : input.original) throw new SandboxError("`starts` must be the number `describe` gave", "invalid")
      const answer = (vm: Vm, more: Partial<SetBootstrapResult> = {}): SetBootstrapResult => ({ changed: false, original: vm.originalBootstrap === undefined, bytes: Buffer.byteLength(vm.bootstrap), starts: vm.starts ?? 0, ...more })
      /** An answer without waiting for the box's lock: behind a create or a pause it would come minutes later, and change the box long after its caller gave up. */
      const early = (vm: Vm): SetBootstrapResult | undefined => {
        if (vm.state === "destroying") throw new SandboxError("being destroyed", "invalid")
        // Never replaced, or brought back already (its answer lost): done, whatever the box did since.
        if (input.original && vm.originalBootstrap === undefined) return answer(vm)
        const doing = vm.state === "creating" ? "being created" : vm.state === "stopping" ? (vm.stopKind === "stop" ? "stopping" : "pausing") : undefined
        if (doing) return answer(vm, { refused: starts === undefined ? "busy" : "not_stopped", detail: `this sandbox is ${doing}: ask again after` })
      }
      const said = early(vmOf(handle))
      if (said) return said
      // The lock of its starts. Nothing is awaited between the checks and `save()`.
      return serial(handle, async () => {
        await settleIfDead(vmOf(handle))
        const vm = vmOf(handle)
        const again = early(vm)
        if (again) return again
        if (starts !== undefined) {
          if (vm.state !== "stopped") return answer(vm, { refused: "not_stopped", detail: `this sandbox is ${vm.state}, not stopped` })
          if (canLoad(vm.snapshot)) return answer(vm, { refused: "not_stopped", detail: "this sandbox is paused, its programs would come back with its memory: stop it first" })
          if ((vm.starts ?? 0) !== starts) return answer(vm, { refused: "started", detail: `this sandbox was started since: ${vm.starts ?? 0} starts, not ${starts}` })
        }
        const first = vm.originalBootstrap ?? vm.bootstrap
        const next = input.original ? first : bootstrapFor(vm, input.bootstrap)
        // With the env that waits for the same boot too.
        if (!input.original) bootstrapFor(nextOf(vm), input.bootstrap)
        if (next === vm.bootstrap) return answer(vm)
        // Brought back without the check, the registry would say it is done while the box still runs the other.
        if (next === first && starts === undefined) throw new SandboxError("this is the bootstrap of the sandbox's create: bring it back with `original: true` and `starts`", "invalid")
        vm.bootstrap = next
        if (next === first) delete vm.originalBootstrap
        else vm.originalBootstrap = first
        save()
        console.log(`[firecracker] ${handle}: ${next === first ? "the bootstrap of its create is back" : "bootstrap replaced"} (${Buffer.byteLength(next)} bytes), run from its next cold boot on`)
        return answer(vm, { changed: true })
      })
    })
  },

  async describe({ handle }) {
    const vm = reg().vms[handle]
    if (!vm) return { state: "missing" }
    if (vm.state === "destroying") return vm.error ? { state: "error", detail: vm.error } : { state: "missing", detail: "being destroyed" }
    const extra = { timings: vm.timings, starts: vm.starts ?? 0, ram: canLoad(vm.snapshot) ? ("saved" as const) : ("none" as const), ...(vm.volumes ? { volumes: vm.volumes.map(({ name, sizeGb, mount, persist }) => ({ name, size: sizeGb, mount, persist })) } : {}), ...updateView(vm) }
    if (vm.state === "creating") return { state: "creating", detail: vm.step ?? "creating", ...extra }
    if (vm.state === "error") return { state: "error", detail: vm.error, ...extra }
    if (vm.state === "stopping") {
      // `stopped` for who reads the state alone: what was asked is not in service yet.
      const restart = restartOf(vm)
      if (restart && !restart.thenStop) return { state: "stopped", transition: "restarting", detail: "restarting…", ...extra }
      return vm.stopKind === "stop"
        ? { state: "stopped", transition: "stopping", detail: "shutting down…", ...extra }
        : { state: "stopped", transition: "pausing", detail: "saving memory…", ...extra }
    }
    if (vm.state === "archived") return { state: "stopped", detail: `archived ${vm.archive?.at ?? ""} — restore before starting`, ...extra }
    // running in the registry: is the process still there (a host reboot, a crash, the OOM killer)?
    await settleIfDead(vm)
    // Killed (the OOM killer, a crash): an error that says why — the platform shows it and offers
    // a start, instead of a box `starting` forever. Without a record (a reboot): just stopped.
    if (vm.state === "stopped" && vm.died) return { state: "error", detail: vm.died.detail, exit: vm.died.result, ...(vm.died.reason ? { reason: vm.died.reason, ...(vm.died.at ? { reasonAt: vm.died.at } : {}) } : {}), ...extra }
    if (vm.state === "stopped") {
      const detail = canLoad(vm.snapshot) ? "memory saved — a start resumes it" : vm.stoppedWhy ? `powered off: ${vm.stoppedWhy} — a start boots it` : "powered off — a start boots it"
      return { state: "stopped", detail, ...extra }
    }
    // Still "running": a caller that starts whatever is not would start a box the panic just paused.
    if (vm.frozenAt) return { state: "running", detail: "paused: the machine's disk pool is nearly full, it resumes on its own", frozen: "pool_full", frozenAt: vm.frozenAt, ...extra }
    return { state: "running", detail: `firecracker · ${vm.size}`, ...extra }
  },

  // ── Builds (RFC 0037): the recipe in a builder microVM, its disk the result ──

  build(input) {
    const ref = buildRefOf(input.buildId)
    const about = { "sandbox.build.id": input.buildId, "sandbox.build.ref": ref, "sandbox.image": input.image }
    return op("build", about, async () => {
      await ensureHost()
      const registryAuth = checkRegistryAuth(input.image, input.registryAuth)
      let traceId: string | undefined
      if (!reg().builds[ref]) {
        // A builder is a box too: refused now, not failed in the background with the pool a little fuller.
        await assertPoolRoom()
        await assertMemoryRoom(sizeOf(input.size).id, ref, undefined, { labels: { "cloud.kind": "build" } })
      }
      // Asked again after what was awaited, as a create: the same build may have come twice at once.
      if (!reg().builds[ref]) {
        const b: Build = {
          ref,
          buildId: input.buildId,
          image: input.image,
          // A builder takes the slice's memory like a box: small unless asked.
          size: sizeOf(input.size).id,
          net: freeNet(),
          state: "running",
          phase: "queued",
          pre: "",
          post: "",
          createdAt: new Date().toISOString(),
        }
        reg().builds[ref] = b
        save()
        const runner = background("sandbox.build", { ...about, "sandbox.size": b.size, ...(input.artifact ? { "sandbox.build.fetched": true } : {}) })
        traceId = runner.traceId
        startBuild(b, { ...input, registryAuth }, runner)
      }
      return {
        ref,
        ...asyncTrace(traceId),
        steps: {
          before: [
            ...(input.artifact?.format === "firecracker-zfs" ? [{ id: "fc:fetch", label: "Fetch from the bucket", kind: "image" as const }] : []),
            { id: "fc:image", label: "Base image", kind: "image", detail: `${input.image}, unpacked in a microVM` },
            { id: "fc:builder", label: "Builder microVM", kind: "runtime", detail: `kernel ${GUEST_KERNEL.version}` },
          ],
          after: [{ id: "fc:disk", label: "Save the disk", kind: "image" }],
        },
      }
    })
  },

  async buildStatus({ ref, cursor = 0 }) {
    const b = reg().builds[ref]
    if (!b) return { state: "failed", phase: "failed", log: "", cursor, error: `no build ${ref} on this machine` }
    // The console from where the last read stopped; read from the start again only after a restart.
    const done = b.state !== "running"
    const log = `${b.pre}${readBuildLog(ref, done).log}${b.post}`
    // All of a finished build's log handed over: its text need not stay in memory.
    if (done && cursor >= log.length) buildLogs.delete(ref)
    return { state: b.state, phase: b.phase, log: log.slice(cursor), cursor: log.length, ...(b.error ? { error: b.error } : {}) }
  },

  /** A full `zfs send` of the build's disk, zstd, straight into the org's bucket (RFC 0041 § 4.3). */
  exportBuild({ ref, target }) {
    return op("export_build", { "sandbox.build.ref": ref }, async () => {
      await ensureHost()
      const b = reg().builds[ref]
      if (!b || b.state !== "ready") throw new SandboxError(`no ready build ${ref} on this machine`, "not_found")
      const running = exportsByRef.get(ref)
      if (running && running.state !== "failed") return { format: "firecracker-zfs" as const }
      const st: ExportStatus = { state: "uploading", format: "firecracker-zfs", bytes: 0 }
      exportsByRef.set(ref, st)
      const upload = background("sandbox.export_build", { "sandbox.build.ref": ref })
      void upload.run(async () => {
        // Full, not an increment on the image: the machine that reads it may never have seen the image.
        const child = spawnChild("zfs", ["send", `${ds.build(ref)}@ready`], { stdio: ["ignore", "pipe", "pipe"] })
        const done = exited(child, "zfs send")
        let up: Awaited<ReturnType<typeof compressAndUpload>>
        try {
          const by = sender(target, { signal: new AbortController().signal, onFailed: (line) => console.warn(`[firecracker] export of ${ref}: ${line}`) })
          up = await compressAndUpload(child.stdout!, target, (n) => (st.bytes = n), by)
        } catch (err) {
          // The bucket refused half-way: `zfs send` would wait on a full pipe forever.
          child.kill()
          await done.catch(() => {})
          throw err
        }
        await done
        Object.assign(st, { state: "done", bytes: up.bytes, ...(up.parts ? { parts: up.parts } : {}) })
        console.log(`[firecracker] build ${ref} exported: ${humanBytes(up.bytes)}`)
      }, () => ({ outcome: "ready", detail: humanBytes(st.bytes ?? 0) })).catch((err) => {
        Object.assign(st, { state: "failed", error: err instanceof Error ? err.message : String(err) })
        console.error(`[firecracker] export of ${ref} failed:`, err)
      })
      return { format: "firecracker-zfs" as const, ...asyncTrace(upload.traceId) }
    })
  },

  async exportStatus({ ref }) {
    return exportsByRef.get(ref) ?? { state: "none" }
  },

  deleteBuild({ ref }) {
    return op("delete_build", { "sandbox.build.ref": ref }, async () => {
      exportsByRef.delete(ref)
      const b = reg().builds[ref]
      if (!b) return
      deleted.add(b)
      delete reg().builds[ref]
      save()
      // Still running: its runner sees the delete at its next step (the builder stopped here ends
      // its wait at once), and removes what it made — and its network, still reserved for it. The
      // network is never touched here: a finished build's number may be a new box's by now.
      if (buildRuns.has(ref)) return void (await stopVmm(builderOf(ref)))
      await destroyDataset(ds.buildWs(ref))
      // Boxes cloned from it keep its blocks (destroyDataset promotes one of them).
      await destroyDataset(ds.build(ref))
      rmSync(buildDir(ref), { recursive: true, force: true })
      buildLogs.delete(ref)
    })
  },

  /**
   * Grow one of a box's disks, running or not (§ 4.12): the zvol (`volsize`), then — running — Firecracker
   * re-reads its size and the guest sees it at once. Its filesystem is grown from inside: the
   * platform runs that through the agent (`resizeInGuest`), or the init does at the next boot. Never
   * a shrink. Without `disk`, nothing grows: the answer says every disk's size.
   */
  grow(input) {
    const { handle, disk, gb } = input
    return op("grow", { "sandbox.handle": handle, ...(disk != null ? { "sandbox.disk.name": disk } : {}), ...(gb != null ? { "sandbox.disk.gb": gb } : {}) }, async () => {
      // The form from before 0.7: refused, not ignored — its caller would believe the disk grown.
      const old = input as { rootGb?: unknown; workspaceGb?: unknown }
      if (old.rootGb != null || old.workspaceGb != null) throw new SandboxError('rootGb and workspaceGb are gone: name one disk and its size, { disk: "root", gb } or { disk: "workspace", gb }', "invalid")
      if ((disk == null) !== (gb == null)) throw new SandboxError("`disk` and `gb` go together: the disk's name and its new size", "invalid")
      await ensureHost()
      return serial(handle, async () => {
        const vm = vmOf(handle)
        if (!["running", "stopped", "stopping"].includes(vm.state)) throw new SandboxError(`cannot grow a sandbox that is ${vm.state}`, "invalid")
        // Everything checked first (the size, never a shrink, the pool), then grown.
        let dataset: string | undefined
        if (disk != null && gb != null) {
          dataset = await diskToGrow(vm, disk, gb)
        }
        if (dataset) await assertPoolRoom({ grow: true })
        const running = vm.state === "running" && (await unitActive(handle))
        let changed = false
        try {
          if (dataset) changed = await growTo(dataset, `${gb}G`)
        } finally {
          // A running guest is told, even if a later step failed — and even when nothing changed now: a
          // grow a previous call made may never have reached it (the call is safe to repeat).
          if (running) await refreshDrives(handle, vm)
        }
        return { disks: await sizesOf(vm), changed, running, resizeInGuest: running }
      })
    })
  },

  // ── Templates: a RAM snapshot plus a ZFS snapshot of both disks ─────────────

  snapshot({ handle }) {
    return op("snapshot", { "sandbox.handle": handle }, async () => {
      assertLegacyDisks(vmOf(handle), "snapshot")
      const tpl = await freezeTemplate(handle, "prebuild")
      return { ref: tpl.ref, ...asyncTrace(tpl.asyncTraceId) }
    })
  },

  /**
   * A copy of a running box (§ 4.10): `{ ref }` once the source runs again, for `create({ from })`
   * on this machine. `model: true` keeps it for many copies (a member's model, § 4.11) instead of one.
   */
  fork({ handle, model }) {
    return op("fork", { "sandbox.handle": handle, "sandbox.fork.model": model === true }, async () => {
      assertLegacyDisks(vmOf(handle), "fork")
      await ensureHost()
      // A copy is a box more: refused before its source is paused, not at the create that follows.
      await assertPoolRoom()
      const tpl = await freezeTemplate(handle, model ? "user" : "fork")
      return { ref: tpl.ref, pauseMs: tpl.pauseMs, ram: tpl.ramKind, ...asyncTrace(tpl.asyncTraceId) }
    })
  },

  /** A running box's disks, without its RAM (RFC 0060): boxes made from it boot, postStart included. */
  // Done before the answer: nothing goes on after it, no trace of its own.
  snapshotDisks({ handle, disks }) {
    return op("snapshot_disks", { "sandbox.handle": handle, ...(disks ? { "sandbox.disks": disks.join(",") } : {}) }, async () => {
      const tpl = await freezeDisks(handle, disks)
      return { ref: tpl.ref, pauseMs: tpl.pauseMs }
    })
  },

  async templateStatus({ ref }) {
    const tpl = reg().templates[ref]
    if (!tpl) return { state: "error", detail: `template ${ref} not found` }
    settleTransfers(tpl)
    if (tpl.state === "error") return { state: "error", detail: tpl.error }
    if (tpl.state === "pending") return { state: "pending", detail: tpl.import ? importDetail(tpl) : "copying the memory" }
    // Booted, never loaded: no RAM to size, no kernel to match.
    if (tpl.kind === "disks") return { state: "ready", detail: "disks only", ...(await templateDisks(tpl)) }
    // Made under another kernel: a copy would boot its disks rather than load its RAM — the
    // platform deletes a member's model that is stale this way (§ 4.11).
    return { state: "ready", detail: `${Math.round(statSync(tpl.mem).size / 1024 ** 2)} MB of RAM`, ...(sameKernel(tpl) ? {} : { stale: true }) }
  },

  deleteTemplate({ ref }) {
    return op("delete_template", { "sandbox.template.ref": ref }, () => {
      // Asked again while it goes: one delete.
      const going = leavingTemplates.get(ref)
      if (going) return going
      const gone = deleteTemplateNow(ref).finally(() => leavingTemplates.delete(ref))
      leavingTemplates.set(ref, gone)
      return gone
    })
  },

  exportTemplate(input) {
    return op("export_template", { "sandbox.template.ref": input.ref }, async () => {
      await ensureHost()
      return exportTemplate(input)
    })
  },

  templateExportStatus,

  importTemplate(input) {
    return op("import_template", { "sandbox.template.ref": String(input.ref).slice(0, 64) }, async () => {
      await ensureHost()
      return importTemplate(input)
    })
  },

  async sizes() {
    const limits = resourceLimits()
    return SIZES.map(({ vcpus: _v, memMib: _m, ...s }) => ({ ...s, diskGb: Math.round(bytesOf(rootSizeFor(s.id)) / GIB), limits }))
  },



  archive({ handle, targets }) {
    return op("archive", { "sandbox.handle": handle }, async () => {
      await ensureHost()
      assertLegacyDisks(vmOf(handle), "archive")
      return taking(handle, "being archived", () => serial(handle, () => archiveVm(vmOf(handle), targets)))
    })
  },

  restore({ handle, targets }) {
    return op("restore", { "sandbox.handle": handle }, async () => {
      await ensureHost()
      return serial(handle, () => restoreVm(vmOf(handle), targets))
    })
  },

  /** Operator: each running box's usage, as the host measures it (`BoxUsage`). */
  async usage() {
    return { at: new Date().toISOString(), boxes: await boxUsage() }
  },

  async list(input?: { compact?: boolean }) {
    const r = reg()
    if (input?.compact === true) return compactList()
    const strip = ({ env: _e, originalBootstrap: _o, ...vm }: Vm) => ({ ...vm, env: Object.keys(_e) })
    const builds = Object.values(r.builds).map(({ pre: _p, post: _q, ...b }) => b)
    return { kernel: { ...GUEST_KERNEL, id: kernelId }, vms: Object.values(r.vms).map(strip), templates: Object.values(r.templates).map(({ export: e, ...t }) => ({ ...t, ...(e ? { export: { state: e.state, ...(e.error ? { error: e.error } : {}) } } : {}) })), images: Object.values(r.images), builds }
  },
}

async function deleteTemplateNow(ref: string) {
  const tpl = reg().templates[ref]
  if (!tpl) return
  // A fork nobody made a copy of: the source's snapshots and its memory.
  if (tpl.kind === "fork") {
    for (const snap of [tpl.disks?.root, tpl.disks?.ws]) if (snap) await run("zfs", ["destroy", snap]).catch(() => {})
    await destroyMem(ref)
    await run("zfs", ["destroy", `${ds.mem(tpl.handle)}@${ref}`]).catch(() => {})
    rmSync(join(STATE, "templates", ref), { recursive: true, force: true })
    delete reg().templates[ref]
    return void save()
  }
  await stopTransfers(ref)
  // A box asked for from it just before keeps what it clones.
  await clonesMade(ref)
  if (tpl.state !== "ready") await clearDisks(tpl)
  // Its disks are clones of `@<ref>` snapshots on the box it was taken from: those go too, unless
  // something still depends on them (boxes cloned from the template, after a promote).
  const origins: string[] = []
  const left: Awaited<ReturnType<typeof readyOf>>[] = []
  const parts = ["root", ...(singleDisk(tpl) ? [] : ["ws"]), ...(tpl.volumes ?? []).filter((v) => v.name !== "workspace").map((v) => tplPart(v.name))]
  for (const part of parts) {
    const origin = (await run("zfs", ["get", "-H", "-o", "value", "origin", ds.tpl(ref, part)]).catch(() => "")).trim()
    if (origin.includes(`@${ref}`)) origins.push(origin)
    if (tpl.kind === "disks") left.push(await readyOf(ds.tpl(ref, part)))
    // Boxes cloned from it keep its blocks (destroyDataset promotes one of them).
    await destroyDataset(ds.tpl(ref, part))
  }
  for (const ready of left) await dropReady(ready)
  for (const snap of origins) {
    await run("zfs", ["destroy", snap]).catch((err) => console.warn(`[firecracker] keeping ${snap}: ${err.message}`))
  }
  // Its memory: boxes cloned their base from it (promoted, they keep its blocks); boxes loaded
  // from it and still running map its file (then it waits in the graveyard, and the snapshot of
  // its source's memory goes with the sweep once nothing is cloned from it).
  await destroyMem(ref)
  await run("zfs", ["destroy", `${ds.mem(tpl.handle)}@${ref}`]).catch(() => {})
  rmSync(join(STATE, "templates", ref), { recursive: true, force: true })
  delete reg().templates[ref]
  save()
}

/**
 * `list({ compact: true })`: one short line per box — what a platform needs to cross the machine's boxes with its own
 * (handle, sandboxId, name, state, size, memory, creation date), none of the templates, images, builds or env. The
 * `state` is the REAL one: a box the registry says `running` whose unit is stopped (`systemctl stop`, a crash) is
 * `stopped` here, like `describe` says — but nothing is written, a read changes nothing. Units are asked a few at a time.
 */
async function compactList() {
  const vms = Object.values(reg().vms)
  const state = new Map<string, CompactVm["state"]>()
  const real = async (vm: Vm): Promise<CompactVm["state"]> => {
    if (vm.state === "running") return (await unitActive(vm.handle)) ? "running" : "stopped"
    if (vm.state === "stopping" || vm.state === "archived") return "stopped"
    return vm.state
  }
  for (let i = 0; i < vms.length; i += 16) await Promise.all(vms.slice(i, i + 16).map(async (vm) => state.set(vm.handle, await real(vm))))
  return {
    at: new Date().toISOString(),
    vms: vms.map((vm): CompactVm => ({
      handle: vm.handle,
      sandboxId: vm.sandboxId,
      name: vm.name,
      state: state.get(vm.handle)!,
      registryState: vm.state,
      size: vm.size,
      memoryMib: specOf(vm).memMib,
      cpus: specOf(vm).cpus,
      image: vm.image,
      createdAt: vm.createdAt,
      ...(vm.labels ? { labels: vm.labels } : {}),
    })),
  }
}

/**
 * A box whose pause was given up runs, and at full speed: a daemon that stopped in the middle of that pause left its
 * VMM paused, its writes limited. Said again to one that runs, it changes nothing. Not to one the pool panic holds.
 */
async function letRun(vm: Vm) {
  await limitScratch(vm.handle, 0)
  if (!vm.frozenAt) await fc(vm.handle, "PATCH", "/vm", { state: "Resumed" })
}

/** What a boot ended as, for its trace: the box running, in error, or destroyed meanwhile. */
function bootOutcome(vm: Vm): Outcome {
  if (vm.state === "running") return { outcome: "running" }
  if (vm.state === "error") return { outcome: "error", detail: vm.error }
  return { outcome: "missing", detail: vm.state }
}

/** A stop's or a pause's slow half, after the answer and in a trace of its own (`sandbox.stop`, `sandbox.pause`). */
function finishLater(vm: Vm, name: "sandbox.stop" | "sandbox.pause") {
  const halt = background(name, { "sandbox.id": vm.sandboxId, "sandbox.handle": vm.handle, "sandbox.size": vm.size })
  void serial(vm.handle, () => halt.run(() => finishStop(vm), () => haltOutcome(vm)))
  return asyncTrace(halt.traceId)
}

function haltOutcome(vm: Vm): Outcome {
  if (vm.state !== "stopped") return { outcome: vm.state === "destroying" ? "missing" : vm.state, detail: vm.error }
  // A pause whose RAM could not be kept ends powered off: said, not hidden in `stopped`.
  return canLoad(vm.snapshot) ? { outcome: "paused" } : { outcome: "stopped", ...(vm.stoppedWhy ? { detail: vm.stoppedWhy } : {}) }
}

/** The network namespace a box's VMM runs in (`fc<n>`): where its guest, 172.16.0.2, is reached from. */
export function netnsOf(handle: string): string | undefined {
  const vm = reg().vms[handle]
  return vm ? netOf(vm.net).netns : undefined
}
