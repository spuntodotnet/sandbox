import { kernelId } from "./host"
import { randomBytes } from "node:crypto"
import { existsSync, readFileSync, rmSync, statSync } from "node:fs"

import http from "node:http"
import { SandboxError } from "./types"

import { BIN, DRIVE_ROOT, DRIVE_WS, FC_ARGS, GUEST_IP, GUEST_MAC, GW_IP, JAILED, JAILER_BIN, JAIL_BASE, MEM_ROOT, NETNS_DIR, RUN, SLICE, STATE, WAKE_PORT, specOf } from "./config"
import { ok, q, run } from "./host-commands"
import { cpuLimits, ensureJailer, jailIdOf, jailSockOf, kernelPathOf, makeJail, memoryLimits, plainSockOf, sockOf, uidOf, unjail, withVmmPaths } from "./jail"
import { ensureNet, netOf } from "./network"
import { Snapshot, Vm, reg, save } from "./registry"
import { dev, ds } from "./zfs"
import { devicesOf, drivesOf, preambleOf } from "./volumes"
import { busyboxFor } from "./busybox"
import { bootExtraFor, bootExtraPreamble, checkBootExtra } from "./boot-extra"
import { BOOTSTRAP_MAX, growfsFor } from "./growfs"
import { clockSyncOf } from "./clock"
import { oomScoreOf } from "./oom-priority"
import { guestEnvOf, movesEnv } from "./guest-env"
import { idleReclaimOf } from "./reclaim"
import { stopReasonOf, type StopReason } from "./oom"
import { step, stepOf } from "./trace"

// ── Firecracker API (HTTP over the box's unix socket) ───────────────────────

export const unitOf = (handle: string) => `spunto-fc-${handle}`

export function fc(handle: string, method: string, path: string, body?: unknown, timeoutMs = 60_000): Promise<any> {
  return step(`firecracker ${method} ${path}`, { "http.request.method": method, "url.path": path, "sandbox.handle": handle }, () => fcCall(handle, method, path, body, timeoutMs))
}

function fcCall(handle: string, method: string, path: string, body: unknown, timeoutMs: number): Promise<any> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body)
    const req = http.request(
      { socketPath: sockOf(handle), method, path, timeout: timeoutMs, headers: { Accept: "application/json", ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}) } },
      (res) => {
        const chunks: Buffer[] = []
        res.on("data", (c) => chunks.push(c))
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8")
          if ((res.statusCode ?? 500) >= 300) {
            let msg = text
            try {
              msg = JSON.parse(text).fault_message ?? text
            } catch {}
            return reject(new SandboxError(`firecracker ${method} ${path}: ${msg} (HTTP ${res.statusCode})`))
          }
          try {
            resolve(text ? JSON.parse(text) : {})
          } catch {
            resolve({})
          }
        })
      },
    )
    req.on("timeout", () => req.destroy(new Error(`firecracker ${method} ${path} timed out`)))
    req.on("error", reject)
    if (payload) req.write(payload)
    req.end()
  })
}

export const unitActive = (handle: string) => ok(run("systemctl", ["is-active", "--quiet", unitOf(handle)]))

// ── Boot, load, snapshot ────────────────────────────────────────────────────

/**
 * Without the jailer only (`SPUNTO_FC_JAILER=0`, and what VMMs started before 2026-10-16 still run):
 * Firecracker as root in the box's netns, its drives bound at fixed paths in a private mount
 * namespace. The memory datasets are unmounted in it first: its copy of each would keep that dataset
 * busy for as long as the box runs, and `zfs destroy` of it — a box removed, a template deleted —
 * would fail. It reaches its memory files through the daemon's namespace (`vmmPath`).
 */
export const LAUNCH = `#!/bin/sh
# spunto-fc launch <netns> <root dev> <ws dev> <api socket>
set -e
exec ip netns exec "$1" unshare --mount --propagation private sh -ec '
  umount -R -l ${MEM_ROOT} 2>/dev/null || true
  mount --bind "$1" ${DRIVE_ROOT}
  mount --bind "$2" ${DRIVE_WS}
  exec ${BIN("firecracker")} --api-sock "$3" ${FC_ARGS.join(" ")}
' launch "$2" "$3" "$4"
`

/**
 * How a VMM's unit ended, as systemd tells its `ExecStopPost` (`$SERVICE_RESULT`: `success`,
 * `oom-kill`, `signal`, `exit-code`…): written next to its socket, read when a box the registry
 * says is running has no process any more. The unit itself is collected (`--collect`): its result
 * would be gone with it. Then its cgroup's `oom_kill` and `oom` (`-` when it cannot be read): the
 * second counts the times the unit reached a limit of ITS OWN with nothing left to reclaim. The
 * slice's ceiling is counted at the slice, so 0 with a kill means the slice was full.
 */
export const EXITED = `#!/bin/sh
cg=$(sed -n 's/^0:://p' /proc/self/cgroup 2>/dev/null)
oom=$(sed -n 's/^oom_kill //p' "/sys/fs/cgroup$cg/memory.events" 2>/dev/null)
own=$(sed -n 's/^oom //p' "/sys/fs/cgroup$cg/memory.events" 2>/dev/null)
printf '%s %s %s %s %s\\n' "$SERVICE_RESULT" "$EXIT_CODE" "$EXIT_STATUS" "\${oom:-0}" "\${own:--}" > "$1"
`
export const exitFileOf = (handle: string) => `${RUN}/${handle}.exit`

/** One Firecracker process: a transient unit in the slice, its netns, its two drives. */
export type Launch = {
  handle: string
  net: number
  memMib: number
  vcpus: number
  /** The cores it may use (`CPUQuota`): its vCPUs, or less (a `nano`'s quarter). */
  cores: number
  root: string
  /** The workspace's device; none for a box with no workspace volume (BAC-393). */
  ws?: string
  /** The data volumes after it, in the order of `DRIVE_VOL(n)`. */
  volumes?: string[]
  /** The root drive is opened read-only (the unpacker's, shared). */
  rootReadOnly?: boolean
  description: string
  /** The serial console to a file (a builder's log), not the journal. */
  console?: string
  /** A sandbox's (not a builder's, nor an unpacker's): what its exceptions are keyed by (`smtpOpen`). */
  sandboxId?: string
  /** Its place when the kernel is out of memory (`oomScoreOf`); 0, as any process, by default. */
  oomScore?: number
}

/**
 * What a box's console says for nothing, kept out of the host's journal. The guest's init looks at the
 * size of `vdb` every second: on a box with one disk the shell says each time that there is none (its
 * `2>/dev/null` comes after the `<` that fails), which was nearly all the journal of a machine held.
 * Said here, not in the init: that one is in every image, and a change to it unpacks them all again.
 * systemd 253 and later; an older one refuses a property it does not know, so it is not told.
 */
export const LOG_FILTER = "~can't open /sys/class/block/vdb/size: no such file"
let systemdVersion: Promise<number> | undefined
export function logFilter(): Promise<string[]> {
  systemdVersion ??= run("systemctl", ["--version"]).then((out) => Number(/^systemd (\d+)/.exec(out)?.[1]) || 0, () => 0)
  return systemdVersion.then((v) => (v >= 253 ? ["-p", `LogFilterPatterns=${LOG_FILTER}`] : []))
}
export const forgetSystemdVersion = () => void (systemdVersion = undefined)

/**
 * The VMM's unit: the jailer (or `launch.sh` without it) in `vms.slice`, its memory and CPU bounded
 * (`cpuLimits`). The jailer chroots into `jailOf(handle)`, joins the box's netns, drops to the box's
 * uid and every capability, and execs Firecracker — the unit's main process from then on, so systemd
 * still sees how it ends (`EXITED`). No cgroup of the jailer's own: the unit is the VMM's cgroup.
 */
export const spawn = stepOf("vmm.spawn", (l: Launch) => ({ "sandbox.handle": l.handle, "vmm.jailed": JAILED }))(async function spawn(l: Launch) {
  const uid = uidOf(l.net)
  if (JAILED) await ensureJailer()
  await ensureNet(l, JAILED ? uid : undefined)
  for (const sock of [plainSockOf(l.handle), jailSockOf(l.handle)]) rmSync(sock, { force: true })
  rmSync(exitFileOf(l.handle), { force: true })
  await run("systemctl", ["reset-failed", unitOf(l.handle)]).catch(() => {})
  if (JAILED) await makeJail(l, uid)
  const sock = JAILED ? jailSockOf(l.handle) : plainSockOf(l.handle)
  await run("systemd-run", [
    `--unit=${unitOf(l.handle)}`,
    `--slice=${SLICE}`,
    "--collect",
    "--quiet",
    `--description=${l.description}`,
    ...memoryLimits(l.memMib).flatMap((p) => ["-p", p]),
    `-p`, "MemorySwapMax=0",
    ...cpuLimits(l.cores).flatMap((p) => ["-p", p]),
    ...(l.oomScore ? ["-p", `OOMScoreAdjust=${l.oomScore}`] : []),
    ...(await logFilter()),
    `-p`, `ExecStopPost=${STATE}/exited.sh ${exitFileOf(l.handle)}`,
    ...(l.console ? ["-p", `StandardOutput=append:${l.console}`, "-p", "StandardError=journal"] : []),
    ...(JAILED
      ? [
          JAILER_BIN,
          "--id", jailIdOf(l.handle),
          "--exec-file", BIN("firecracker"),
          "--uid", String(uid),
          "--gid", String(uid),
          "--chroot-base-dir", JAIL_BASE,
          "--netns", `${NETNS_DIR}/${netOf(l.net).netns}`,
          "--",
          "--api-sock", "/run/api.sock",
          ...FC_ARGS,
        ]
      : [`${STATE}/launch.sh`, netOf(l.net).netns, l.root, l.ws ?? "/dev/null", sock]),
  ])
  for (let i = 0; i < 200 && !existsSync(sock); i++) await new Promise((r) => setTimeout(r, 10))
  if (!existsSync(sock)) throw new SandboxError(`firecracker did not start — journalctl -u ${unitOf(l.handle)}`)
})

export async function spawnVmm(vm: Vm) {
  // Written before anything can run in the box: a daemon that stops here must not leave a start nobody counted.
  vm.starts = (vm.starts ?? 0) + 1
  save()
  const size = specOf(vm)
  const drives = devicesOf(vm)
  await spawn({ handle: vm.handle, net: vm.net, memMib: size.memMib, vcpus: size.vcpus, cores: size.cpus, root: dev(ds.root(vm.handle)), ws: drives.find((d) => d.id === "ws")?.device, volumes: drives.filter((d) => d.id !== "ws").map((d) => d.device), description: `Spunto sandbox ${vm.sandboxId} (${vm.name})`, sandboxId: vm.sandboxId, oomScore: oomScoreOf(vm) })
}

/**
 * What else a box reads from MMDS, under `/sandbox/…`, at every boot (`at: "boot"`) and every load
 * of a RAM (`"load"`): what the caller's bootstrap needs and the env should not carry — Spunto
 * Sandbox's daemon hands its guest agent there at a boot (a load has it running already). None by
 * default: the data store holds `spunto` alone. Its whole size stays under `--mmds-size-limit`
 * (4 MiB, `FC_ARGS`), `spunto` included.
 */
let guestData: ((at: "boot" | "load", handle: string) => Record<string, string> | undefined) | undefined
export function setGuestData(fn: typeof guestData) {
  guestData = fn
}

/**
 * What the box reads from MMDS: a new generation every boot and load, and its env. `resume:
 * "reconnect"` on a load of its own RAM: the platform dropped the agent's connection when it stopped
 * the box, so the agent dials at once instead of probing a dead socket first (§ 4.4). `resume:
 * "reidentify"` on a fork: the RAM of another box, a new env — the agent takes the new identity
 * without the processes going (§ 4.10).
 */
export function mmdsData(vm: Vm, opts: { resume?: boolean; reidentify?: boolean } = {}) {
  const { file: env, preamble: envPreamble } = guestEnvOf(vm.env, opts.resume === true && !opts.reidentify && !vm.envMoved)
  const boot = opts.resume === undefined && !opts.reidentify
  const extra = guestData?.(boot ? "boot" : "load", vm.handle)
  const before = envPreamble + clockSyncOf() + preambleOf(vm)
  const own = idleReclaimOf() + vm.bootstrap
  const after = bootExtraFor(vm.handle, vm.bootExtra, before + own) + own
  const growfs = growfsFor(vm.handle, before + after, JSON.stringify([extra, env, before, after]).length * 1.4)
  const bootstrap = before + (growfs?.preamble ?? "") + after
  // At a cold boot only: a load finds its programs running, and its bootstrap is not started again.
  const busybox = boot ? busyboxFor(vm, JSON.stringify([extra, env, bootstrap, growfs?.data]).length * 1.4) : undefined
  return {
    ...(extra ? { sandbox: extra } : {}),
    spunto: {
      generation: randomBytes(6).toString("hex"),
      now: String(Math.floor(Date.now() / 1000)),
      hostname: vm.name.toLowerCase().replace(/[^a-z0-9-]/g, "-").slice(0, 63) || "sandbox",
      env: Buffer.from(`${env}\n`).toString("base64"),
      bootstrap: Buffer.from((busybox?.preamble ?? "") + bootstrap).toString("base64"),
      ...(busybox ? { busybox: busybox.data } : {}),
      ...(growfs ? { growfs: growfs.data } : {}),
      ...(opts.reidentify ? { resume: "reidentify" } : opts.resume ? { resume: "reconnect" } : {}),
    },
  }
}

/** How the env this RAM holds was given: its own load gives it the same way (`guestEnvOf`). */
function noteEnv(vm: Vm) {
  if (movesEnv(vm.env)) vm.envMoved = true
  else delete vm.envMoved
}

/** A script for `setBootExtra`, checked against the bootstrap this box has. */
export const bootExtraOf = (vm: Vm, script: unknown) => checkBootExtra(script, guestEnvOf(vm.env).preamble + clockSyncOf() + preambleOf(vm) + idleReclaimOf() + vm.bootstrap)

/** A bootstrap for `setBootstrap`, checked with what this box adds to it: past the limit it would not start at all. */
export function bootstrapFor(vm: Vm, bootstrap: unknown): string {
  if (typeof bootstrap !== "string" || !bootstrap.trim()) throw new SandboxError("the bootstrap must be a shell script, not empty", "invalid")
  if (bootstrap.includes("\0")) throw new SandboxError("the bootstrap cannot hold a NUL character", "invalid")
  // Its boot extra counts: the box would boot without it, and nobody would have asked for that.
  const rest = guestEnvOf(vm.env).preamble + clockSyncOf() + preambleOf(vm) + idleReclaimOf() + bootExtraPreamble(vm.bootExtra)
  const room = BOOTSTRAP_MAX - Buffer.byteLength(rest)
  if (Buffer.byteLength(bootstrap) > room) throw new SandboxError(`the bootstrap is too long for this sandbox: ${Buffer.byteLength(bootstrap)} bytes, ${room} at most`, "invalid")
  return bootstrap
}

export function kernelArgs(opts: { init?: string; readOnly?: boolean; args?: string[] } = {}) {
  return [
    "console=ttyS0",
    "reboot=k",
    "panic=1",
    "pci=off",
    "quiet",
    "i8042.noaux",
    "i8042.nomux",
    "i8042.dumbkbd",
    "root=/dev/vda",
    opts.readOnly ? "ro" : "rw",
    `ip=${GUEST_IP}::${GW_IP}:255.255.255.252::eth0:off`,
    // Not by default any more: zeroing every freed page includes the boot, when the kernel hands
    // all of the RAM to its allocator — an xlarge touched its 16 GB in 6 s and the OOM killer took
    // it (2026-10-11, § 15). Free RAM leaves the memory file through the balloon's free page
    // reporting instead (`BALLOON`). `SPUNTO_FC_INIT_ON_FREE=1` brings it back, for a machine whose
    // boxes are few and small; `SPUNTO_FC_KERNEL_EXTRA_ARGS` adds other arguments.
    ...(process.env.SPUNTO_FC_INIT_ON_FREE === "1" ? ["init_on_free=1"] : []),
    ...(pageReporting() ? [`page_reporting.page_reporting_order=${pageReportingOrder()}`] : []),
    ...(process.env.SPUNTO_FC_KERNEL_EXTRA_ARGS ?? "").split(/\s+/).filter((a) => /^[a-z0-9_.]+(=[A-Za-z0-9_.,:-]+)?$/.test(a)),
    `init=${opts.init ?? "/.spunto/tini"}`,
    "--",
    ...(opts.args ?? ["/.spunto/init"]),
  ].join(" ")
}

/**
 * A balloon that never inflates (`amount_mib: 0`), for its **free page reporting**: the guest tells
 * Firecracker which ranges it freed (2 MiB and up, ~2 s later) and Firecracker `MADV_DONTNEED`s
 * them. A box's resident RAM goes down again when it frees memory (a process gone, a
 * `drop_caches`), and those pages read as zeros in a snapshot — not stored at all in a memory dataset (lz4):
 * what `init_on_free` gave the memory files, without touching every page at boot (§ 15). On a box
 * whose RAM was loaded from a file, a reported page reads as the file's again — free all the same
 * for the guest, just not smaller on disk. Pre-boot only: a box booted before keeps going without
 * it until its next cold boot. `SPUNTO_FC_FREE_PAGE_REPORTING=0` turns it off.
 */
export const BALLOON = { amount_mib: 0, deflate_on_oom: true, stats_polling_interval_s: 0, free_page_reporting: true }
export const pageReporting = () => process.env.SPUNTO_FC_FREE_PAGE_REPORTING !== "0"

/**
 * The smallest free block the guest reports to the balloon, as a buddy order (2^order pages): the
 * kernel's default is the pageblock order, 9 (2 MiB), and a busy box's free memory is rarely made of
 * such blocks — the host keeps the rest resident (RSS 7.26 GB against 3.5 GB once the order was 5,
 * hammerbot, 2026-12-16). The parameter of a built-in module goes on the command line as
 * `<module>.<name>` (`page_reporting.page_reporting_order`); the kernel takes 0 to 10 (MAX_PAGE_ORDER).
 * `SPUNTO_FC_PAGE_REPORTING_ORDER` sets it (9 gives the kernel's default back); anything else than
 * an integer from 0 to 10 is the default, 5. Read at the boot of each box: one already running — or
 * restored from a memory snapshot, whose kernel was booted with the old line — keeps its order until
 * its next cold boot.
 */
export const DEFAULT_PAGE_REPORTING_ORDER = 5
export function pageReportingOrder(raw = process.env.SPUNTO_FC_PAGE_REPORTING_ORDER): number {
  const v = (raw ?? "").trim()
  return /^(?:[0-9]|10)$/.test(v) ? Number(v) : DEFAULT_PAGE_REPORTING_ORDER
}
export let balloonWarned = false
export async function addBalloon(handle: string) {
  if (!pageReporting()) return
  try {
    await fc(handle, "PUT", "/balloon", BALLOON)
  } catch (err) {
    // A Firecracker without it (before 1.14): the box boots all the same, its free RAM stays resident.
    if (!balloonWarned) console.warn(`[firecracker] no free page reporting: ${err instanceof Error ? err.message : err}`)
    balloonWarned = true
  }
}

/**
 * Firecracker 1.17 offers virtio-blk discard on a writable drive (`"discard": true`): without it the
 * guest's `fstrim` fails ("the discard operation is not supported") and what a box writes then
 * deletes stays allocated in its zvol. An older binary rejects the field, so it is sent only when
 * the binary on this machine says 1.17 or later; `SPUNTO_FC_DISCARD=0` turns it off.
 */
let discardOk: Promise<boolean> | undefined
const binaryDiscards = () =>
  (discardOk ??= run(BIN("firecracker"), ["--version"]).then(
    (out) => {
      const m = /(\d+)\.(\d+)\.\d+/.exec(out)
      return !!m && (Number(m[1]) > 1 || Number(m[2]) >= 17)
    },
    () => false,
  ))
export const supportsDiscard = async () => process.env.SPUNTO_FC_DISCARD !== "0" && (await binaryDiscards())
export const resetDiscard = () => void (discardOk = undefined)
/**
 * Boxes that get discard although `SPUNTO_FC_DISCARD=0`: handles or sandbox ids in `SPUNTO_FC_DISCARD_BOXES`
 * (comma-separated) or one per line in `${STATE}/discard-boxes`, read at each cold boot (no restart of the
 * daemon). For a trial on a disposable box; the Firecracker 1.17 check still applies.
 */
export function discardListed(vm?: Pick<Vm, "handle" | "sandboxId">) {
  if (!vm) return false
  const file = `${STATE}/discard-boxes`
  const lines = (existsSync(file) ? readFileSync(file, "utf8").split("\n") : []).concat((process.env.SPUNTO_FC_DISCARD_BOXES ?? "").split(","))
  return lines.map((l) => l.trim()).some((l) => l && (l === vm.handle || l === vm.sandboxId))
}
/**
 * `cache_type` of a writable drive (`SPUNTO_FC_DRIVE_CACHE`): Firecracker's default, `Unsafe`, does not
 * advertise VIRTIO_BLK_F_FLUSH, so the guest's flush/fsync (ext4 journal, SQLite WAL) go nowhere; `Writeback`
 * advertises it and each guest flush becomes an fsync of the zvol on the host. Default `unsafe`: nothing is
 * sent (today's behaviour, and a binary that does not know the field is never offered it). An unknown value
 * is the default, said once. Only on PUT /drives: Firecracker's PATCH (PartialDrive) does not take it, and a
 * restored snapshot brings back the cache type its device was frozen with.
 */
const warnedCache = new Set<string>()
export function driveCacheType(raw = process.env.SPUNTO_FC_DRIVE_CACHE): "Writeback" | undefined {
  const v = (raw ?? "").trim().toLowerCase()
  if (v === "writeback") return "Writeback"
  if (v !== "" && v !== "unsafe" && !warnedCache.has(v)) {
    warnedCache.add(v)
    console.warn(`[firecracker] SPUNTO_FC_DRIVE_CACHE=${raw}: unknown (unsafe or writeback), using unsafe`)
  }
  return undefined
}
export const writableDrive = async (id: string, path: string, vm?: Pick<Vm, "handle" | "sandboxId">) => ({
  drive_id: id,
  path_on_host: path,
  is_root_device: id === "root",
  is_read_only: false,
  ...(driveCacheType() ? { cache_type: driveCacheType() } : {}),
  ...((await supportsDiscard()) || (discardListed(vm) && (await binaryDiscards())) ? { discard: true } : {}),
})

export const coldBoot = stepOf("vmm.boot", (vm: Vm) => ({ "sandbox.handle": vm.handle, "sandbox.size": vm.size }))(async function coldBoot(vm: Vm) {
  const size = specOf(vm)
  await spawnVmm(vm)
  const h = vm.handle
  await fc(h, "PUT", "/boot-source", { kernel_image_path: kernelPathOf(), boot_args: kernelArgs() })
  await fc(h, "PUT", "/drives/root", await writableDrive("root", DRIVE_ROOT, vm))
  // After the root, in this order: the guest sees them as vdb, vdc… (`preambleOf`).
  for (const d of drivesOf(vm)) await fc(h, "PUT", `/drives/${d.id}`, await writableDrive(d.id, d.path, vm))
  await fc(h, "PUT", "/machine-config", { vcpu_count: size.vcpus, mem_size_mib: size.memMib, track_dirty_pages: true })
  await fc(h, "PUT", "/network-interfaces/eth0", { iface_id: "eth0", host_dev_name: "tap0", guest_mac: GUEST_MAC })
  await addBalloon(h)
  await fc(h, "PUT", "/mmds/config", { version: "V2", network_interfaces: ["eth0"] })
  await fc(h, "PUT", "/mmds", mmdsData(vm))
  noteEnv(vm)
  await fc(h, "PUT", "/actions", { action_type: "InstanceStart" })
  // Booted from the disk: dirty pages tracked from the first one, so its first snapshot is a Diff
  // holding all of its memory (`Boot`).
  vm.diffable = false
  vm.sinceBoot = true
  vm.base = undefined
  vm.kernel = kernelId
})

export const loadSnapshot = stepOf("vmm.load", (vm: Vm, snap: Snapshot, opts: { reidentify?: boolean } = {}) => ({ "sandbox.handle": vm.handle, "vmm.snapshot.own": snap.own, "vmm.reidentify": opts.reidentify === true }))(async function loadSnapshot(vm: Vm, snap: Snapshot, opts: { reidentify?: boolean } = {}) {
  await spawnVmm(vm)
  const h = vm.handle
  // Its own RAM is its VMM's to read; a model's is shared, read-only (`withVmmPaths`).
  const files = [snap.vmstate, snap.mem].map((path) => ({ path, own: snap.own }))
  await withVmmPaths(h, uidOf(vm.net), files, ([vmstate, mem]) =>
    fc(h, "PUT", "/snapshot/load", {
      snapshot_path: vmstate,
      mem_backend: { backend_type: "File", backend_path: mem },
      track_dirty_pages: true,
      resume_vm: false,
      // Not `clock_realtime`: it moves kvmclock over the time the box was stopped, which is the guest scheduler's clock.
      // Programs busy at the pause could then keep all the others from running for minutes (2026-12-30: no agent, no
      // network). The guest's date is the init's to set, from `now` in MMDS.
    }),
  )
  // Consumed before the box runs again: from here on, its disk moves past this RAM.
  if (snap.own) {
    snap.loadable = false
    save()
  }
  // Not part of a snapshot: the data store starts empty after a load.
  await fc(h, "PUT", "/mmds", mmdsData(vm, opts.reidentify ? { reidentify: true } : { resume: snap.own }))
  if (opts.reidentify || !snap.own) noteEnv(vm)
  // Its RAM knows its disks at the size they had when it was frozen: Firecracker re-reads them
  // before the resume — so before the knock, after which the init's `grow_fs` reads the size.
  await refreshDrives(h, vm)
  await fc(h, "PATCH", "/vm", { state: "Resumed" })
  vm.diffable = snap.own
  vm.sinceBoot = false
  // A template's file is never written again: a Diff of this box can go over a copy of it.
  vm.base = snap.own ? undefined : snap.mem
  vm.kernel = snap.kernel
  knock(vm)
})

/**
 * A running box's disks changed size (grown under it): Firecracker re-reads their size and tells
 * the guest's virtio-blk, which sees the new capacity at once — its filesystem is grown next, from
 * inside (`grow_fs` in the init, or the platform's post-fork for an older init).
 */
export async function refreshDrives(handle: string, vm?: Pick<Vm, "sandboxId" | "volumes">) {
  const drives = [{ id: "root", path: DRIVE_ROOT }, ...(vm ? drivesOf(vm) : [{ id: "ws", path: DRIVE_WS }])]
  for (const { id, path } of drives) await fc(handle, "PATCH", `/drives/${id}`, { drive_id: id, path_on_host: path })
}

/**
 * Tell the init, now, that a new generation is in MMDS: a TCP connection to its WAKE_PORT from the
 * box's namespace. In the background, a few tries (between two of its listens, the port is closed
 * for a moment): without it, the init finds out within the second anyway.
 */
export function knock(vm: Vm) {
  void (async () => {
    for (let i = 0; i < 8; i++) {
      if (await ok(run("ip", ["netns", "exec", netOf(vm.net).netns, BIN("busybox"), "nc", "-w", "1", GUEST_IP, String(WAKE_PORT)], { input: "", timeoutMs: 3_000 }))) return
      await new Promise((r) => setTimeout(r, 50))
    }
  })()
}

export const stopVmm = stepOf("vmm.stop", (handle: string) => ({ "sandbox.handle": handle }))(async function stopVmm(handle: string) {
  await run("systemctl", ["stop", unitOf(handle)], { timeoutMs: 30_000 }).catch(() => {})
  for (const sock of [plainSockOf(handle), jailSockOf(handle)]) rmSync(sock, { force: true })
  await unjail(handle).catch((err) => console.warn(`[firecracker] ${handle}: its jail stays (${err instanceof Error ? err.message : err})`))
  // Stopped on purpose: nothing to report about how it ended.
  rmSync(exitFileOf(handle), { force: true })
})

/** Which limit the kernel's OOM killer enforced, from the unit cgroup's `oom` counter: its own, the slice's, or not known. */
export function oomDetailOf(own: string) {
  if (!/^\d+$/.test(own)) return "start it again once there is room, or on another machine"
  if (Number(own) > 0) return "the sandbox reached its own limit (its RAM, plus a margin for its microVM and the host's cache of its disk writes) — start it again"
  return `the memory this machine gives its sandboxes (${SLICE}) was full — start it again once there is room, or on another machine`
}

/**
 * Why a box's VMM is gone when nobody stopped it, from its unit's `ExecStopPost` (`EXITED`) — or
 * undefined: no record (a host reboot, an older daemon's unit), or a clean exit.
 */
export function deathOf(handle: string): { result: string; detail: string; reason?: StopReason; at?: string } | undefined {
  let line: string
  let at: string | undefined
  try {
    line = readFileSync(exitFileOf(handle), "utf8").trim()
    // Written when the unit ended: the moment, for a box found dead long after.
    at = statSync(exitFileOf(handle)).mtime.toISOString()
  } catch {
    return undefined
  }
  // The fourth and fifth fields (the unit cgroup's `oom_kill` and `oom`) are absent from the record of an older daemon's script.
  const [result = "", code = "", status = "", oom = "", own = ""] = line.split(/\s+/)
  if (!result || result === "success") return undefined
  const reason = stopReasonOf({ result, code, status, oomKills: Number(oom) || 0 })
  if (reason === "oom_killed") {
    return {
      result,
      reason,
      at,
      detail: `killed for lack of memory (OOM): ${oomDetailOf(own)}`,
    }
  }
  return { result, at, detail: `the microVM ended on its own (${result}${code ? `, ${code}${status ? ` ${status}` : ""}` : ""}) — journalctl -u ${unitOf(handle)}` }
}

/**
 * A box the registry says `running` whose VMM is gone: `stopped` in the registry, said why. Left
 * `running`, it counted in the admission (`committedMib`) for good — seen on test-2 on 2026-10-20: a
 * large the OOM killer took held 8 GiB of what the machine admits for 30 h, through two restarts of
 * the daemon, until its sandbox was deleted by hand. Killed (a record, `deathOf`): `died` keeps the
 * record, and `describe` still says `error` and why. Without one (a host reboot, a clean exit): `why`.
 * True when it was settled. Not under the box's lock: a start in progress keeps the last word.
 */
export async function settleIfDead(vm: Vm, why = `its microVM ended without being asked to (journalctl -u ${unitOf(vm.handle)})`): Promise<boolean> {
  if (vm.state !== "running") return false
  const active = await unitActive(vm.handle)
  if (vm.state !== "running" || active) return false
  const death = deathOf(vm.handle)
  vm.state = "stopped"
  vm.died = death
  vm.stoppedWhy = death ? undefined : why
  console.warn(`[firecracker] ${vm.handle}: ${death?.detail ?? why} — stopped`)
  save()
  return true
}

/** Every box the registry says `running`, checked against its VMM (`settleIfDead`). */
export async function settleDeadVms() {
  for (const vm of Object.values(reg().vms)) await settleIfDead(vm)
}
