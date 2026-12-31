import { rmSync } from "node:fs"
import { MIN_POOL_FREE, MIN_POOL_FREE_PCT, POOL_ALERT_PCT, KEEP_USER_RAM_DAYS, KEEP_BUILDS, KEEP_BUILD_DAYS, KEEP_UNUSED_BUILD_DAYS, KEEP_UNUSED_IMAGE_DAYS, KEEP_IMAGES, PRUNE_DRY_RUN } from "./config"
import { buildDir, buildLogs, buildRuns } from "./builds"
import { run } from "./host-commands"
import { imageJobs, leaving, repositoryOf } from "./images"
import { reg, save, type Build, type Image } from "./registry"
import { poolFree, poolReserve, poolSize, ds, exists, held } from "./zfs"

// ── Pruning ─────────────────────────────────────────────────────────────────
// The pool filled up twice (2026-12-13/14) for want of this: every image a new digest unpacked, and
// every build, stayed for good. Never `destroyDataset` here: it promotes a clone's origin, which keeps
// the blocks. A disk that something is still a clone of is left where it is.

const hasClones = async (dataset: string) =>
  (await run("zfs", ["list", "-H", "-t", "snapshot", "-o", "clones", "-d", "1", dataset])).split("\n").some((l) => l.trim() && l.trim() !== "-")

/** `host:5000/x:tag@sha256:…` → `host:5000/x`: the digests of one repository are one group. */
export const repoOf = (image: string) => repositoryOf(image.split("@")[0]!)

/**
 * Whether a disk is not there, as ZFS says it. Any other failure of `zfs list` throws: a record is forgotten on this
 * answer, and one whose disk is still there would leave it to nobody.
 */
const isGone = async (dataset: string) => !(await held(dataset))

/** Destroy `datasets` unless any has clones, or `still` says no at the last moment; true when they went (or would, in a dry run). */
async function destroyUnlessCloned(datasets: string[], what: string, still = () => true): Promise<boolean> {
  const there: string[] = []
  for (const d of datasets) if (!(await isGone(d))) there.push(d)
  for (const d of there) if (await hasClones(d)) return false
  if (!still()) return false
  if (!there.length) {
    console.log(`[firecracker] prune: ${what} has no disk left${PRUNE_DRY_RUN() ? " (dry run: would forget it)" : ": forgotten"}`)
    return true
  }
  if (PRUNE_DRY_RUN()) {
    console.log(`[firecracker] prune (dry run): would destroy ${what}`)
    return true
  }
  for (const d of there) await run("zfs", ["destroy", "-r", d], { timeoutMs: 120_000 })
  return true
}

/** Of each image reference (private ones apart), the `keep` newest ready disks stay, and any with clones. */
export function pruneImages(keep = KEEP_IMAGES): Promise<string[]> {
  // One at a time: two images unpacked together each start one, and the second failed on a disk the first had just destroyed.
  const run = pruningImages.then(() => pruneImagesNow(keep))
  pruningImages = run.catch(() => {})
  return run
}
let pruningImages: Promise<unknown> = Promise.resolve()

async function pruneImagesNow(keep: number): Promise<string[]> {
  const groups = new Map<string, Image[]>()
  for (const i of Object.values(reg().images)) {
    if (i.state !== "ready" || imageJobs.has(i.id)) continue
    const k = `${i.private ? "private:" : ""}${repoOf(i.image)}`
    groups.set(k, [...(groups.get(k) ?? []), i])
  }
  const gone: string[] = []
  for (const list of groups.values()) {
    list.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    for (const old of list.slice(Math.max(keep, 1))) {
      try {
        if (!(await destroyUnlessCloned([ds.image(old.id)], `image ${old.id} (${old.image})`))) continue
        gone.push(old.id)
        if (PRUNE_DRY_RUN()) continue
        delete reg().images[old.id]
        save()
        console.log(`[firecracker] image ${old.id} (${old.image}${sizeSaid(old.bytes)}) pruned: ${keep} newer ones, no clones, ${old.usedAt ? `last used ${old.usedAt.slice(0, 10)}` : "last use not known"}`)
      } catch (err) {
        console.warn(`[firecracker] could not prune the image ${old.id} (${old.image}): ${err instanceof Error ? err.message : String(err)}`)
      }
    }
  }
  return gone
}

function forgetBuild(ref: string) {
  delete reg().builds[ref]
  save()
  rmSync(buildDir(ref), { recursive: true, force: true })
  buildLogs.delete(ref)
}

/** Of each base image, the `keep` newest ready builds stay, and any younger than `days` or with clones. */
export async function pruneBuilds(keep = KEEP_BUILDS, days = KEEP_BUILD_DAYS): Promise<string[]> {
  const groups = new Map<string, Build[]>()
  for (const b of Object.values(reg().builds)) {
    if (b.state !== "ready" || buildRuns.has(b.ref)) continue
    groups.set(repoOf(b.image), [...(groups.get(repoOf(b.image)) ?? []), b])
  }
  const limit = new Date(Date.now() - days * 86_400_000).toISOString()
  const gone: string[] = []
  for (const list of groups.values()) {
    list.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    for (const old of list.slice(Math.max(keep, 1))) {
      if (old.createdAt > limit) continue
      try {
        if (!(await destroyUnlessCloned([ds.build(old.ref), ds.buildWs(old.ref)], `build ${old.ref} (${old.image})`))) continue
        gone.push(old.ref)
        if (PRUNE_DRY_RUN()) continue
        forgetBuild(old.ref)
        console.log(`[firecracker] build ${old.ref} pruned: ${keep} newer ones, older than ${days} days, no clones`)
      } catch (err) {
        console.warn(`[firecracker] could not prune the build ${old.ref}: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
  }
  return gone
}

const DAY = 86_400_000
const sizeSaid = (bytes?: number) => (bytes ? `, ${(bytes / 1024 ** 3).toFixed(1)} GB` : "")

/** What `pruneUnused` needs to know of a build or an image. */
type Unused = {
  rec: { usedAt?: string }
  what: string
  /** The one its boxes are clones of, then the others. */
  datasets: [string, ...string[]]
  /** Still the registry's record of it. */
  here: () => boolean
  forget: () => void
}

/**
 * Destroys `u` once nothing has used it for `days`; true when it went (or would, in a dry run). Never with clones: a
 * clone is a use, so the days count from the last one gone. One whose last use is not known (from before it was kept)
 * counts from the first look, not from its creation. One whose disk is not there any more (taken by hand, a pool made
 * again) is forgotten at once: no box can be made from it. `leave` is called right before the destroy, nothing awaited between.
 */
async function pruneUnused(u: Unused, days: number, leave?: () => void): Promise<boolean> {
  // Read before the first await: a box made from it meanwhile writes another.
  const seen = u.rec.usedAt
  const used = Date.parse(seen ?? "")
  const age = Date.now() - used
  // Used within a day: nothing to ask ZFS, this runs every ten minutes.
  if (age < DAY) return false
  const still = () => {
    if (u.rec.usedAt !== seen || !u.here()) return false
    leave?.()
    return true
  }
  try {
    if (await isGone(u.datasets[0])) {
      if (!(await destroyUnlessCloned(u.datasets, u.what, still))) return false
      if (!PRUNE_DRY_RUN()) u.forget()
      return true
    }
    // Written in a dry run too: a date is no destruction, and the days must count for it to say anything.
    if (Number.isNaN(used) || (await hasClones(u.datasets[0]))) {
      u.rec.usedAt = new Date().toISOString()
      save()
      return false
    }
    if (age < days * DAY) {
      if (PRUNE_DRY_RUN()) console.log(`[firecracker] prune (dry run): ${u.what} would go on ${new Date(used + days * DAY).toISOString().slice(0, 10)}, unless used before`)
      return false
    }
    if (!(await destroyUnlessCloned(u.datasets, `${u.what}, not used since ${seen!.slice(0, 10)}`, still))) return false
    if (PRUNE_DRY_RUN()) return true
    u.forget()
    console.log(`[firecracker] ${u.what} pruned: not used since ${seen!.slice(0, 10)} (${days} days or more), no clones`)
    return true
  } catch (err) {
    console.warn(`[firecracker] could not prune the ${u.what}: ${err instanceof Error ? err.message : String(err)}`)
    return false
  }
}

/**
 * Any ready build nothing has used for `days`, the newest of its base image too: `pruneBuilds` always
 * keeps that one, and a recipe nobody runs any more kept its disk for good. One that is wanted again is
 * passed over at the create (`sourceOf`: the plain image, `ignoredFrom`), and its app builds it again.
 */
export async function pruneUnusedBuilds(days = KEEP_UNUSED_BUILD_DAYS): Promise<string[]> {
  if (!(days > 0)) return []
  const gone: string[] = []
  for (const b of Object.values(reg().builds)) {
    if (b.state !== "ready" || buildRuns.has(b.ref)) continue
    const what = `build ${b.ref} (${b.image}${sizeSaid(b.bytes)})`
    if (await pruneUnused({ rec: b, what, datasets: [ds.build(b.ref), ds.buildWs(b.ref)], here: () => reg().builds[b.ref] === b && !buildRuns.has(b.ref), forget: () => forgetBuild(b.ref) }, days)) gone.push(b.ref)
  }
  return gone
}

/**
 * Any unpacked image nothing has used for `days`, the newest of its repository too: `pruneImages` always keeps that
 * one. One that is wanted again is pulled and unpacked again (`ensureImage`, which waits for a destroy under way).
 */
export async function pruneUnusedImages(days = KEEP_UNUSED_IMAGE_DAYS): Promise<string[]> {
  if (!(days > 0)) return []
  const gone: string[] = []
  for (const i of Object.values(reg().images)) {
    if (i.state !== "ready" || imageJobs.has(i.id)) continue
    let left = () => {}
    const leave = () => void leaving.set(i.id, new Promise<void>((r) => (left = r)))
    const forget = () => {
      delete reg().images[i.id]
      save()
    }
    try {
      const what = `image ${i.id} (${i.image}${sizeSaid(i.bytes)})`
      if (await pruneUnused({ rec: i, what, datasets: [ds.image(i.id)], here: () => reg().images[i.id] === i && !imageJobs.has(i.id), forget }, days, leave)) gone.push(i.id)
    } finally {
      leaving.delete(i.id)
      left()
    }
  }
  return gone
}

/**
 * The RAM of a member's model (`kind: "user"`) older than `days`: the template becomes a `disks` one
 * (its boxes boot its disks, postStart included — only the processes it had are lost) and the RAM
 * dataset goes. The registry first: a destroy that fails leaves an orphan RAM, never a template
 * that points at nothing. Never one a box holds a clone of.
 */
export async function pruneUserRam(days = KEEP_USER_RAM_DAYS): Promise<string[]> {
  if (!days) return []
  const limit = new Date(Date.now() - days * 86_400_000).toISOString()
  const gone: string[] = []
  // A template in error has no RAM dataset left: its path is only noise in the registry.
  for (const t of Object.values(reg().templates)) {
    if (t.state === "error" && (t.mem || t.vmstate) && !PRUNE_DRY_RUN() && !(await exists(ds.mem(t.ref)))) {
      Object.assign(t, { mem: "", vmstate: "" })
      save()
    }
  }
  for (const t of Object.values(reg().templates)) {
    if (t.kind !== "user" || t.state !== "ready" || !t.mem || t.createdAt > limit) continue
    try {
      const mem = ds.mem(t.ref)
      if (!(await exists(mem)) || (await hasClones(mem).catch(() => true))) continue
      if (PRUNE_DRY_RUN()) {
        console.log(`[firecracker] prune (dry run): would drop the RAM of ${t.ref} (older than ${days} days)`)
        gone.push(t.ref)
        continue
      }
      Object.assign(t, { kind: "disks", vmstate: "", mem: "" })
      save()
      gone.push(t.ref)
      console.log(`[firecracker] template ${t.ref}: RAM dropped after ${days} days, its boxes boot its disks`)
      await run("zfs", ["destroy", "-r", mem], { timeoutMs: 120_000 })
      await run("zfs", ["destroy", `${ds.mem(t.handle)}@${t.ref}`]).catch(() => {})
    } catch (err) {
      console.warn(`[firecracker] could not drop the RAM of ${t.ref}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  return gone
}

/** Twice the default reserve (5 %): how far a reserve raised by hand takes the alert with it. */
const LOW_CAP_PCT = 10
/**
 * Under this, in bytes, the pool is low: POOL_ALERT_PCT, or twice the reserve — but a reserve raised for more
 * margin (10 %) must not make the pruning aggressive up to 20 %, that is for good: its share counts double up
 * to LOW_CAP_PCT only. Never under the reserve itself: where new boxes are refused, the pruning makes room.
 */
export const lowMark = (size: number, fixed = MIN_POOL_FREE, reservePct = MIN_POOL_FREE_PCT, alertPct = POOL_ALERT_PCT) =>
  Math.max(2 * fixed, (size * Math.max(alertPct, reservePct, Math.min(2 * reservePct, LOW_CAP_PCT))) / 100)

/** Below `lowMark` a box or a build may still be accepted, but the next deployment may not be: say so, greppable. */
export async function warnIfPoolLow() {
  const [free, reserve, size] = [await poolFree(), await poolReserve(), await poolSize()]
  if (free === undefined || free >= lowMark(size)) return false
  const gb = (n: number) => (n / 1024 ** 3).toFixed(1)
  console.warn(`[firecracker] POOL LOW: ${gb(free)} GB free (${size ? ((free / size) * 100).toFixed(1) : "?"} %), ${gb(reserve)} GB reserved (new boxes and builds are refused below it)`)
  return true
}

/** Each kind of pruning on its own: one that throws must not keep the others from running. */
export async function pruneDisks() {
  // Under the alert, the pruning turns aggressive: one image per repository, builds of a day or more, RAM of user templates after a day.
  const low = await warnIfPoolLow().catch(() => false)
  const jobs = low
    ? [() => pruneImages(1), () => pruneBuilds(1, 1), pruneUnusedBuilds, pruneUnusedImages, () => pruneUserRam(Math.min(1, KEEP_USER_RAM_DAYS || 1))]
    : [pruneImages, pruneBuilds, pruneUnusedBuilds, pruneUnusedImages, pruneUserRam]
  for (const job of jobs) {
    await job().catch((err) => console.warn(`[firecracker] prune: ${err instanceof Error ? err.message : String(err)}`))
  }
}
