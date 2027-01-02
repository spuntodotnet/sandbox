import { existsSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import { SandboxError } from "./types"
import { DATASET, GIB, POOL, MIN_POOL_FREE, MIN_POOL_FREE_PCT, MIN_POOL_FREE_REUSE, SCRATCH, ZVOL, bytesOf } from "./config"
import { ok, run } from "./host-commands"
import { step } from "./trace"

// ── ZFS ─────────────────────────────────────────────────────────────────────

export const ds = {
  image: (id: string) => `${DATASET}/images/${id}`,
  root: (handle: string) => `${DATASET}/vms/${handle}-root`,
  ws: (sandboxId: string) => `${DATASET}/ws/${sandboxId}`,
  /** A template's own copy of a disk — a clone, so the box it came from can go (`destroyDataset`). */
  tpl: (ref: string, part: string) => `${DATASET}/templates/${ref}-${part}`,
  /** A disk being received from a bucket, until it is known to be what was sent: nothing is ever made from one. */
  incoming: (ref: string, part: string) => `${DATASET}/imports/${ref}-${part}`,
  /** A build's root disk (a clone of its image, the recipe run on it), and the builder's scratch /workspace. */
  build: (ref: string) => `${DATASET}/builds/${ref}`,
  buildWs: (ref: string) => `${DATASET}/builds/${ref}-ws`,
  /** A box's or a template's memory files: a filesystem, mounted at `memDir(name)`. */
  mem: (name: string) => `${DATASET}/mem/${name}`,
}
/** A box's own directory in SCRATCH: bound into its jail for a snapshot, never another box's. */
export function scratchOf(handle: string) {
  const dir = join(SCRATCH, handle)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  return dir
}
export const dev = (dataset: string) => `${ZVOL}/${dataset}`
export const exists = (dataset: string) => ok(run("zfs", ["list", "-H", "-o", "name", dataset]))
/** `exists`, but a `zfs` that could not answer throws: for a caller that would take "no" for "there is no data here". */
export const held = (dataset: string) =>
  run("zfs", ["list", "-H", "-o", "name", dataset]).then(
    () => true,
    (err: Error) => {
      if (/dataset does not exist/.test(err.message)) return false
      throw err
    },
  )
export const volsizeOf = async (dataset: string) => Number((await run("zfs", ["get", "-Hp", "-o", "value", "volsize", dataset])).trim()) || 0

/**
 * What is left in the pool, in bytes: 0 is a full pool, undefined an answer that is no number (an empty one too, which
 * `Number` reads as 0). A `zfs get` that fails throws.
 */
export async function poolFree(): Promise<number | undefined> {
  const said = (await run("zfs", ["get", "-Hp", "-o", "value", "available", DATASET])).trim()
  return said && Number(said) >= 0 ? Number(said) : undefined
}
/** The pool's size: what is used plus what is free; 0 when unknown. */
export async function poolSize() {
  const used = Number((await run("zfs", ["get", "-Hp", "-o", "value", "used", POOL]).catch(() => "")).trim()) || 0
  const free = await poolFree()
  return used && free !== undefined ? used + free : 0
}
/** What a new box, build or grow must leave in the pool: MIN_POOL_FREE, or its share of the pool if larger. */
export async function poolReserve(withShare = true) {
  if (!withShare) return MIN_POOL_FREE
  const used = Number((await run("zfs", ["get", "-Hp", "-o", "value", "used", POOL]).catch(() => "")).trim()) || 0
  const free = await poolFree()
  return Math.max(MIN_POOL_FREE, used && free !== undefined ? ((used + free) * MIN_POOL_FREE_PCT) / 100 : 0)
}
/** `grow`: a disk of a box that exists already is held to the fixed reserve only, never to the pool's share. */
/**
 * `reuse`: a create that takes back a /workspace already on this machine (a rollback, a rebuild): its
 * big disk is allocated, only a clone of the root is new — held to a floor of `SPUNTO_FC_MIN_POOL_FREE_REUSE_GB` (1)
 * rather than refused with the new boxes, or a full pool would refuse the very rollback that frees it.
 */
export const assertPoolRoom = (opts: { grow?: boolean; reuse?: boolean } = {}) => step("engine.pool_room", undefined, async (span) => {
  const free = await poolFree()
  const reserve = opts.reuse ? Math.min(await poolReserve(false), MIN_POOL_FREE_REUSE) : await poolReserve(!opts.grow)
  if (free === undefined) return
  span?.setAttribute("zfs.pool.free_bytes", free)
  // A full pool is refused whatever the reserve is set to, 0 included.
  if (!free || free < reserve) throw new SandboxError(`the machine's disk pool is nearly full (${(free / GIB).toFixed(1)} GB left): free space on it first`, "invalid")
})

/** Grow a zvol to `size` (never shrink): true when it changed. Sparse: it costs nothing yet. */
export async function growTo(dataset: string, size: string): Promise<boolean> {
  const want = bytesOf(size)
  if ((await volsizeOf(dataset)) >= want) return false
  // In bytes, up to a whole volblocksize (16k): what zfs requires, whatever spelling `size` had.
  await run("zfs", ["set", `volsize=${Math.ceil(want / 16384) * 16384}`, dataset])
  return true
}

/**
 * udev makes the link of a new zvol, usually in a few ms. Under heavy writes it can take more than 5 s, the wait
 * there was: three pauses writing 24 GB of RAM at once failed the create of another box (2026-12-31).
 */
const DEV_WAIT_MS = 30_000
export async function waitDev(dataset: string) {
  const t0 = Date.now()
  while (!existsSync(dev(dataset))) {
    if (Date.now() - t0 >= DEV_WAIT_MS) throw new SandboxError(`${dev(dataset)} did not appear in ${DEV_WAIT_MS / 1000} s`)
    await new Promise((r) => setTimeout(r, 50))
  }
  const took = Date.now() - t0
  if (took > 5000) console.warn(`[firecracker] ${dev(dataset)} took ${(took / 1000).toFixed(1)} s to appear: the disks are busy`)
}

/**
 * How e2fsprogs (or the C library) says errno 512 (ERESTARTSYS), which has no name outside the kernel. ZFS answers it to the first open of
 * a zvol when it could not take its global lock (`spa_namespace_lock`) in `zvol_open_timeout_ms`, 1 s by default: other
 * zfs commands held it. Nothing was opened, so nothing was written; `waitDev` cannot see it coming, each open can meet it.
 */
const ZVOL_OPEN_BUSY = /Unknown (code B 0|error 512)\b/
/** The waits before each new try, in ms: ZFS waited a second itself before it gave up. */
const MKFS_WAITS_MS = [500, 1000, 2000, 4000]

/** An empty ext4 on a disk just made, once its device is there. Tried again when ZFS was too busy to open it, never on another error. */
export async function mkfs(dataset: string, label: string, args: string[] = [], waits = MKFS_WAITS_MS) {
  await waitDev(dataset)
  for (let i = 0; ; i++) {
    try {
      await run("mkfs.ext4", ["-q", "-F", ...args, "-L", label, dev(dataset)], { timeoutMs: 120_000 })
      return
    } catch (err) {
      if (i >= waits.length || !ZVOL_OPEN_BUSY.test(err instanceof Error ? err.message : String(err))) throw err
      console.warn(`[firecracker] ${dataset}: ZFS too busy to open it, mkfs tried again in ${waits[i]} ms (${i + 1}/${waits.length})`)
      await new Promise((r) => setTimeout(r, waits[i]))
    }
  }
}

/**
 * Destroy a zvol. One a template or a clone still depends on (its snapshot has clones) hands its
 * snapshots to a clone first (`zfs promote`), so a builder box goes while its template stays.
 */
export async function destroyDataset(dataset: string, opts: { patient?: boolean } = {}) {
  if (!(await exists(dataset))) return
  for (let again = 0; ; again++) {
    await handOver(dataset)
    try {
      return await destroyFree(dataset, opts)
    } catch (err) {
      // A clone since: the box it came from is going too, and has just handed it its snapshots.
      if (again >= 3 || !/dependent clones/i.test(err instanceof Error ? err.message : "")) throw err
    }
  }
}

/** Give the snapshots something was cloned from to one of those clones, until none is left. */
async function handOver(dataset: string) {
  for (let i = 0; i < 5; i++) {
    // The clone of the newest snapshot that has any: a promote takes every snapshot up to its
    // origin, so one is enough however many copies there are (the oldest's took one per snapshot).
    const withClones = (await run("zfs", ["list", "-H", "-t", "snapshot", "-o", "clones", "-s", "createtxg", "-d", "1", dataset]))
      .split("\n")
      .map((l) => l.split(",").map((s) => s.trim()).filter((s) => s && s !== "-"))
      .filter((c) => c.length)
    if (!withClones.length) break
    const clone = withClones.at(-1)![0]!
    // A promote moves this dataset's snapshots to the clone: one of the same name there (a member's
    // snapshot taken from a box built from a build — both have `@ready`) makes zfs refuse ("conflicting
    // snapshot"), and the box stayed `destroying` for good (2026-10-12, e2e). Ours are renamed first:
    // this dataset goes, what moves keeps its blocks under a name of its own.
    const names = async (ds: string) =>
      // Unreadable: nothing known to clash — the promote says so if something does.
      (await run("zfs", ["list", "-H", "-t", "snapshot", "-o", "name", "-d", "1", ds]).catch(() => "")).split("\n").map((l) => l.trim().split("@")[1]).filter(Boolean) as string[]
    const theirs = new Set(await names(clone))
    for (const n of await names(dataset)) {
      if (theirs.has(n)) await run("zfs", ["rename", `${dataset}@${n}`, `${dataset}@${n}-of-${dataset.split("/").pop()}`])
    }
    // A copy destroyed at the same time as this one: gone since the list, it needs nothing any more.
    await run("zfs", ["promote", clone]).catch(async (err) => {
      if (await exists(clone)) throw err
    })
  }
}

async function destroyFree(dataset: string, opts: { patient?: boolean }) {
  // Right after its VMM exits, a zvol can still be held for a moment: "dataset is busy". 5 s were not
  // always enough for a box's disks (a CI box, 2026-12-21: busy at 00:49, free by 01:08): `patient` goes on
  // for a minute in all — a quarter of a second at first, then two. A box still busy after that stays
  // `destroying`, and `sweepDestroying` takes it up again. What is not a box's (a template's memory, which
  // waits in the graveyard) still gives up after 5 s.
  for (let i = 0; ; i++) {
    try {
      return void (await run("zfs", ["destroy", "-r", dataset], { timeoutMs: 120_000 }))
    } catch (err) {
      if (i >= (opts.patient ? 50 : 20) || !/busy/i.test(err instanceof Error ? err.message : "")) throw err
      await new Promise((r) => setTimeout(r, i < 20 ? 250 : 2000))
    }
  }
}
