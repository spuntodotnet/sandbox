/**
 * Spunto Sandbox's engine: Firecracker microVMs on this machine, one per sandbox, whose RAM a pause
 * keeps and a start loads back. Run as root on the host (a systemd service): it needs /dev/kvm, ZFS,
 * network namespaces and systemd. The VMMs do not: each runs under Firecracker's jailer, in a chroot
 * and with a uid of its own. Everything lives under three roots:
 *
 *   /opt/spunto-fc       binaries (firecracker, jailer, snapshot-editor, crane, tini, busybox) and kernels
 *   /var/lib/spunto-fc   registry.json (root only: it holds each box's env, token included),
 *                        archives in transit, builds' logs; mem/ is where the memory datasets mount,
 *                        jail/ where each VMM's chroot is
 *   <pool>/spunto        ZFS: images/<id> (an OCI image unpacked into ext4, @ready), vms/<handle>-root
 *                        (a clone of it), ws/<sandboxId> (/workspace, kept across rebuilds), and
 *                        imports/<ref>-<disk> (a disk being received, until it is checked),
 *                        mem/<handle|ref>: RAM snapshots of boxes and templates, a filesystem each
 *
 * The box itself: the image's filesystem plus `/.spunto/` (tini as PID 1, a static busybox, and
 * `init`, guest.ts), booted with a shared kernel. Its main process is the caller's `bootstrap`, with
 * the env it reads from **MMDS** — never from the disk or the command line: two clones of one RAM
 * snapshot get one token each, and `init` notices a new generation in MMDS after every start.
 *
 * Network: every box has its own network namespace with the same inside (tap0 172.16.0.1, guest
 * 172.16.0.2 — a snapshot can be loaded anywhere), and a veth to the host on its own /30 of
 * 10.89.0.0/16. Out to the internet only: no box reaches the host, another box or a private
 * network. Nothing comes in but what the host opens into the box's namespace.
 *
 * One engine per machine: its state is the process's (the registry file, the locks), configured by
 * the environment (`SPUNTO_FC_*`, config.ts). Modules, in the order a box meets them:
 *
 *   config      paths, sizes, every SPUNTO_FC_* setting
 *   registry    registry.json, and one operation at a time per box (`serial`)
 *   admission   memory: whether a box may start now (`capacity` otherwise)
 *   zfs         datasets, zvols, the pool's room
 *   images      OCI image → ext4 zvol, unpacked inside a throwaway microVM
 *   network     a netns, a tap and a veth per box; NAT, egress rules, fair shaping, no SMTP
 *   jail        the jailer: a chroot and a uid per VMM, CPU limits
 *   vmm         Firecracker's API, boot, load, the guest's MMDS
 *   guest       the guest's init and the unpacker's (baked into every image's disk)
 *   memory      memory files: one ZFS filesystem per box or template, the scratch they are written to
 *   snapshots   pause, freeze, fork, Diff/Full, clean shutdowns
 *   pause-queue one pause writes its RAM at a time
 *   throttle    how fast it writes it
 *   lifecycle   create and destroy
 *   update      what changes after the create, and the restart it takes
 *   builds      a recipe in a builder microVM
 *   transfers   a copy of disks out to a bucket and back, on any machine
 *   archive     a stopped box's disks out to a bucket and back
 *   usage       what each box uses, measured on the host
 *   host        host setup at first use (kernel, jailer, datasets, network rules)
 *   engine      the operations
 *
 * `§ n` in comments: a section of the design notes this engine grew from (Spunto's RFC 0039, where
 * each choice was measured on real machines) — summarized on the documentation's Design notes page.
 */

export { engine, netnsOf } from "./engine"
export { envInService } from "./update"
export { BIN, GUEST_IP, STATE, DATASET, SLICE } from "./config"
export * from "./types"
export { IFB_UP, IFB_DOWN, GUEST_KERNEL, GUEST_KERNELS, pickKernel, SIZES, sizeOf, rootSizeFor, rootSizeOf, specOf, resourceLimits, checkResources, maxDiskGb, bytesOf } from "./config"
export { JAILER_RELEASE, uidOf, jailIdOf, blockDeviceOf, cpuLimits, memoryLimits } from "./jail"
export { ensureHost, KERNEL, kernelId } from "./host"
export { firecrackerHostInfo as hostInfo, firecrackerHostInfo, boxUsage, sliceMaxMb, unitCgroups, objsetStats, type BoxUsage } from "./usage"
export { netOf, uplinkAddresses, tapOwnerOf, netShaping, netClassOf, redirectsTo, smtpOpen, BLOCKED_DESTINATIONS } from "./network"
export { GUEST_INIT, UNPACK_INIT } from "./guest"
export { IMAGE_REF, ConsoleTail, repositoryOf, registryOf, checkRegistryAuth, dockerConfigOf, refusalOf, scrub } from "./images"
export { BALLOON, kernelArgs, deathOf, setGuestData, pageReportingOrder, DEFAULT_PAGE_REPORTING_ORDER } from "./vmm"
export { idleReclaimOf, RECLAIM_LINE, idleReclaimEvery, idleReclaimFloorMib, idleReclaimCooldown } from "./reclaim"
export { GUEST_BUSYBOX, GUEST_BUSYBOX_FILE, GUEST_BUSYBOX_LIST, busyboxPreamble, ensureGuestBusybox, getsBusybox, readBusyboxList, resetGuestBusybox } from "./busybox"
export { GROWFS, growfsFor, growfsPreamble, growfsOn, checkGrowfs } from "./growfs"
export { clockSyncOf, clockSyncEvery, CLOCK_PERL } from "./clock"
export { memoryNow, growthOf, admitMibFor, memoryRoom, droppableCache, overcommitRatio, announcedFits } from "./admission"
export { scratchProblem, inMem, vmmPath } from "./memory"
export { canLoad, sameKernel, ramKindOf, migrateLegacyMemory } from "./snapshots"
export { BuildLog, buildRefOf } from "./builds"
export { compressAndUpload, downloadInto, humanBytes, upload } from "./artifact"

import { forgetStarted, held } from "./admission"
import { buildRuns } from "./builds"
import { resetHost } from "./host"
import { sweepDestroying } from "./lifecycle"
import { imageIdOf } from "./images"
import { forgive, sweepMem } from "./memory"
import { resetPauses } from "./pause-queue"
import { resetBrakes } from "./throttle"
import { resetTransfers } from "./transfers"
import { resetRegistry, serial } from "./registry"
import { migrateLegacyMemory, resetMigration } from "./snapshots"
import { mmdsData } from "./vmm"

/** For tests only. */
export const _test = {
  mmdsData,
  held,
  sweepMem,
  sweepDestroying,
  migrateLegacyMemory,
  serial,
  forgive,
  imageIdOf,
  buildRuns,
  /** As after a restart of the daemon: registry read again, host set up again. */
  restart() {
    resetRegistry()
    resetHost()
    resetMigration()
    forgetStarted()
    resetPauses()
    resetBrakes()
    resetTransfers()
  },
}
