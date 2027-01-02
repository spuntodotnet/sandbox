import { spawn as spawnChild } from "node:child_process"
import { createHash } from "node:crypto"
import { humanBytes } from "./artifact"
import { exited } from "./builds"
import { DATASET, GIB, PANIC_POOL_FREE_PCT, SIZES, checkResources, maxDiskGb, transferRate } from "./config"
import { ms, run } from "./host-commands"
import { panicFirstPct } from "./panic"
import { Template, reg, save } from "./registry"
import { asyncTrace, background, detached, type Background } from "./trace"
import { TransferError, checkHeaders, checkUrl, receiveObject, said, sendObject } from "./transfer-io"
import { SandboxError, type ImportSource, type TemplateDisk, type TemplateExportStatus, type TemplateManifest, type WriteTarget } from "./types"
import { WORKSPACE, checkVolumes, tplPart } from "./volumes"
import { destroyDataset, ds, exists, held, poolFree, poolReserve, poolSize } from "./zfs"

// ── A copy of disks to a bucket, and back ───────────────────────────────────
//
// An export reads the template's own `@ready` snapshots: the box it was taken from is neither stopped nor changed. An import
// receives each disk under `imports/`, a place nothing is made from; once every one is there, and is what was sent,
// they are renamed into the template's. Until then the template is `pending`: whenever it stops, it ends in `error`
// and its disks go, at the next start of the daemon if it was this one that stopped.

const invalid = (why: string) => new SandboxError(why, "invalid")

// ── What a template holds ───────────────────────────────────────────────────

const disksIn = (t: Pick<Template, "volumes" | "volumeDisks">) => ["root", ...(t.volumeDisks ?? (t.volumes ? t.volumes.map((v) => v.name) : [WORKSPACE]))]
const partOf = (disk: string) => (disk === "root" ? "root" : tplPart(disk))

type Measured = { name: string; sizeBytes: number; usedBytes: number; maxBytes: number }
/** A snapshot does not change, and who follows an export asks often: measured once. */
const measured = new WeakMap<Template, Promise<Measured[]>>()
function disksOf(tpl: Template): Promise<Measured[]> {
  const known = measured.get(tpl)
  if (known) return known
  const now = Promise.all(disksIn(tpl).map((name) => measure(name, ds.tpl(tpl.ref, partOf(name)))))
  measured.set(tpl, now)
  now.catch(() => measured.delete(tpl))
  return now
}
async function measure(name: string, dataset: string): Promise<Measured> {
  const numbers = async (of: string, props: string[]) => (await run("zfs", ["get", "-Hp", "-o", "value", props.join(","), of])).trim().split("\n").map(Number)
  const [[sizeBytes, usedBytes, logical], [block], said] = await Promise.all([
    numbers(`${dataset}@ready`, ["volsize", "referenced", "logicalreferenced"]),
    numbers(dataset, ["volblocksize"]),
    run("zfs", ["send", "-nP", `${dataset}@ready`]),
  ])
  const announced = Number(/^size\s+(\d+)$/m.exec(said)?.[1])
  if (![sizeBytes, usedBytes, logical, block, announced].every((n) => Number.isFinite(n)) || !block) throw new SandboxError(`${dataset}: zfs did not say its size`)
  return { name, sizeBytes: sizeBytes!, usedBytes: usedBytes!, maxBytes: maxObjectBytes(Math.max(announced, logical!), logical!, block) }
}

/** A record's header in a stream. */
const RECORD = 312
/**
 * What an exported object can be at most. Not the size `zfs send -nP` announces: that one is an estimate, under the real one by
 * 0.5 % on a full disk and by 2.3 % on one with a hole between every two blocks (ZFS 2.4). Each block has a header, and so
 * has each hole, at most one per block; then zstd adds 1/256 to what it cannot compress. 1 MiB for the ends.
 */
export const maxObjectBytes = (stream: number, logical: number, block: number) => {
  const whole = stream + 2 * RECORD * Math.ceil(logical / block) + 1024 ** 2
  return whole + Math.ceil(whole / 256)
}

/** `templateStatus`'s `disks`. Absent when zfs cannot say: the state of a template does not hang on it. */
export async function templateDisks(tpl: Template): Promise<{ disks?: TemplateDisk[] }> {
  try {
    return { disks: (await disksOf(tpl)).map(({ name, sizeBytes, usedBytes, maxBytes }) => ({ name, sizeGb: Math.round((sizeBytes / GIB) * 100) / 100, usedBytes, maxBytes })) }
  } catch {
    return {}
  }
}

// ── The manifest ────────────────────────────────────────────────────────────

const VERSION = 1
function manifestOf(tpl: Template, disks: Measured[]): TemplateManifest {
  return {
    format: "firecracker-zfs",
    version: VERSION,
    size: tpl.size,
    ...(tpl.resources ? { resources: tpl.resources } : {}),
    ...(tpl.volumes ? { volumes: tpl.volumes.map(({ name, sizeGb, mount, persist }) => ({ name, sizeGb, mount, persist })) } : {}),
    ...(tpl.volumeDisks ? { volumeDisks: tpl.volumeDisks } : {}),
    disks: disks.map(({ name, sizeBytes, usedBytes }) => ({ name, sizeBytes, usedBytes })),
  }
}

const isObject = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x)
function onlyFields(x: Record<string, unknown>, fields: string[], what: string) {
  const other = Object.keys(x).find((k) => !fields.includes(k) && x[k] !== undefined)
  if (other !== undefined) throw invalid(`${what}: unknown field ${JSON.stringify(other.slice(0, 40))}`)
}
const isCount = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0

/** A manifest as it was given, checked whole against this machine's own bounds: it comes from outside. */
export function checkManifest(raw: unknown): TemplateManifest {
  if (!isObject(raw)) throw invalid("manifest: the one `exportTemplate` answered, please")
  if (raw.format !== "firecracker-zfs") throw invalid("manifest: not one of a copy of disks (`format` is not firecracker-zfs)")
  // Before the fields: a later version may well have others.
  if (raw.version !== VERSION) throw invalid(`manifest: version ${JSON.stringify(raw.version)?.slice(0, 20)} is not known to this engine, which reads version ${VERSION}: update it`)
  onlyFields(raw, ["format", "version", "size", "resources", "volumes", "volumeDisks", "disks"], "manifest")
  if (!SIZES.some((s) => s.id === raw.size)) throw invalid(`manifest: no size ${JSON.stringify(raw.size)?.slice(0, 40)} on this machine`)
  const resources = checkResources(raw.resources)
  let volumes: TemplateManifest["volumes"]
  if (raw.volumes !== undefined) {
    if (!Array.isArray(raw.volumes) || !raw.volumes.every(isObject)) throw invalid("manifest: volumes is a list")
    for (const v of raw.volumes) onlyFields(v, ["name", "sizeGb", "mount", "persist"], "manifest: a volume")
    // `size` always there: one without is an old form that means something else (`isLegacyWorkspace`).
    volumes = checkVolumes(raw.volumes.map(({ sizeGb, ...v }) => ({ ...v, size: sizeGb ?? null })))
  }
  const volumeDisks = raw.volumeDisks as string[] | undefined
  if (volumeDisks !== undefined) {
    const known = volumes ? volumes.map((v) => v.name) : [WORKSPACE]
    if (!Array.isArray(volumeDisks) || new Set(volumeDisks).size !== volumeDisks.length || !volumeDisks.every((n) => known.includes(n))) throw invalid("manifest: volumeDisks names volumes of it, once each")
  }
  const names = disksIn({ volumes, volumeDisks })
  if (!Array.isArray(raw.disks) || raw.disks.length !== names.length || !raw.disks.every(isObject)) throw invalid(`manifest: disks is the list of what it holds (${names.join(", ")})`)
  const max = maxDiskGb()
  const disks = names.map((name) => {
    const d = (raw.disks as Record<string, unknown>[]).find((x) => x.name === name)
    if (!d) throw invalid(`manifest: nothing of the disk ${name}`)
    onlyFields(d, ["name", "sizeBytes", "usedBytes"], "manifest: a disk")
    const most = name === "root" ? max.root : max.ws
    if (!isCount(d.sizeBytes) || !d.sizeBytes || d.sizeBytes > most * GIB) throw invalid(`manifest: the disk ${name} is of 1 byte to ${most} GiB on this machine`)
    if (!isCount(d.usedBytes)) throw invalid(`manifest: usedBytes of the disk ${name} is a number of bytes`)
    return { name, sizeBytes: d.sizeBytes, usedBytes: d.usedBytes }
  })
  return { format: "firecracker-zfs", version: VERSION, size: raw.size as string, ...(resources ? { resources } : {}), ...(volumes ? { volumes } : {}), ...(volumeDisks ? { volumeDisks } : {}), disks }
}

// ── What the caller gives: one address per disk, or more ────────────────────

/** Exactly one of `what` per disk. */
function perDisk<T>(given: unknown, names: string[], what: string, check: (x: Record<string, unknown>, where: string) => T): Map<string, T> {
  if (!isObject(given)) throw invalid(`${what}: one per disk, by name (${names.join(", ")})`)
  const other = Object.keys(given).find((k) => !names.includes(k))
  if (other !== undefined) throw invalid(`${what}: no disk ${JSON.stringify(other.slice(0, 40))} in this copy (${names.join(", ")})`)
  return new Map(
    names.map((name) => {
      const x = Object.hasOwn(given, name) ? given[name] : undefined
      if (!isObject(x)) throw invalid(`${what}: none for the disk ${name}`)
      return [name, check(x, `${what}.${name}`)]
    }),
  )
}

/** A part is held in memory while it is sent. */
const MAX_PART = 512 * 1024 ** 2
function checkTarget(t: Record<string, unknown>, where: string): WriteTarget {
  if (t.kind === "resumable") return { kind: "resumable", url: checkUrl(t.url, `${where}.url`) }
  if (t.kind !== "multipart") throw invalid(`${where}: kind is multipart or resumable`)
  if (!isCount(t.partSize) || !t.partSize || t.partSize > MAX_PART) throw invalid(`${where}: partSize is a number of bytes, ${MAX_PART / 1024 ** 2} MiB at most`)
  if (!Array.isArray(t.parts) || !t.parts.length || t.parts.length > 10_000) throw invalid(`${where}: parts is a list of 1 to 10000 addresses`)
  return { kind: "multipart", uploadId: String(t.uploadId ?? ""), partSize: t.partSize, parts: t.parts.map((u, i) => checkUrl(u, `${where}.parts[${i}]`)) }
}
function checkSource(s: Record<string, unknown>, where: string): ImportSource {
  const url = checkUrl(s.url, `${where}.url`)
  const headers = checkHeaders(s.headers, where)
  if (!isCount(s.bytes) || !s.bytes) throw invalid(`${where}: bytes is the object's size, as the export said it`)
  if (typeof s.sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(s.sha256)) throw invalid(`${where}: sha256 is the object's, as the export said it (64 hexadecimal digits)`)
  return { url, ...(headers ? { headers } : {}), bytes: s.bytes, sha256: s.sha256.toLowerCase() }
}

/**
 * `imp-…`, never what the engine names a template itself. A disk is `<ref>-<part>`, and a volume's part is `vol-<name>`: with a `vol`
 * of its own, the ref of one import could name a disk of another.
 */
export function checkImportRef(ref: unknown): string {
  if (typeof ref !== "string" || !/^imp-[a-z0-9]+(-[a-z0-9]+)*$/.test(ref) || ref.length > 64) throw invalid("ref: `imp-`, then lowercase letters, digits and single dashes, 64 characters at most")
  if (ref.split("-").includes("vol")) throw invalid("ref: `vol` cannot be one of its words")
  return ref
}
export const isImport = (ref?: string) => !!ref?.startsWith("imp-")

// ── One at a time each way ──────────────────────────────────────────────────

type Way = "export" | "import"
type Live = { abort: AbortController; started: boolean; done: Promise<void>; /** An import's: what it has still to write, about. */ left?: number }
/** Transfers of this process, waiting or going, by way and ref. What the registry says goes on and is not here was a daemon's before. */
const live = new Map<string, Live>()
let lanes: Record<Way, Promise<void>> = { export: Promise.resolve(), import: Promise.resolve() }

/** `work` in its turn. Never rejects. */
function inLane(way: Way, work: () => Promise<void>): Promise<void> {
  return (lanes[way] = lanes[way].then(() => detached(work)).catch((err) => console.error(`[firecracker] ${way}: ${said(err)}`)))
}

/** `work` does not fail: it writes what it ended as. Stopped before its turn, it is not begun. */
function start(way: Way, ref: string, trace: Background, outcome: () => { outcome: string; detail?: string }, work: (me: Live) => Promise<void>, left?: number) {
  const key = `${way}:${ref}`
  const me: Live = { abort: new AbortController(), started: false, done: Promise.resolve(), left }
  live.set(key, me)
  me.done = inLane(way, async () => {
    me.started = !me.abort.signal.aborted
    try {
      await trace.run(async () => (me.started ? work(me) : undefined), () => (me.abort.signal.aborted ? { outcome: "missing", detail: "deleted" } : outcome()))
    } finally {
      if (live.get(key) === me) live.delete(key)
    }
  })
}

/** Stops what goes on for `ref`, and waits until its processes are gone. What only waited for its turn is forgotten at once. */
export async function stopTransfers(ref: string) {
  for (const way of ["export", "import"] as const) {
    const t = live.get(`${way}:${ref}`)
    if (!t) continue
    t.abort.abort(new TransferError("stopped: the copy was deleted"))
    if (t.started) await t.done
    else live.delete(`${way}:${ref}`)
  }
}

/** Refs whose delete is under way: a second one waits for it, and nothing new starts from them. */
export const leavingTemplates = new Map<string, Promise<void>>()
const assertStays = (ref: string) => {
  if (leavingTemplates.has(ref)) throw invalid(`${ref} is being deleted`)
}

// ── Export ──────────────────────────────────────────────────────────────────

const LOST = "interrupted by a restart of the node daemon: ask again"
/** What an export or an import of a daemon before this one says it is doing, said as it is: nobody does it any more. */
export function settleTransfers(tpl: Template) {
  const e = tpl.export
  if (e && (e.state === "queued" || e.state === "uploading") && !live.has(`export:${tpl.ref}`)) {
    endExport(e, `${LOST}, with new addresses`)
    save()
  }
  if (tpl.import && tpl.state === "pending" && !live.has(`import:${tpl.ref}`)) {
    Object.assign(tpl, { state: "error", error: LOST })
    tpl.import.left = true
    save()
    void inLane("import", () => clearImport(tpl))
  }
}
function endExport(e: TemplateExportStatus, error: string) {
  e.state = "failed"
  e.error = error
  for (const d of Object.values(e.disks)) if (d.state !== "done") d.state = "failed"
}

export async function exportTemplate({ ref, targets }: { ref: string; targets: Record<string, WriteTarget> }) {
  const find = () => {
    assertStays(ref)
    const tpl = reg().templates[ref]
    if (!tpl) throw new SandboxError(`no template ${ref} on this machine`, "not_found")
    if (tpl.kind !== "disks") throw invalid("only a copy of the disks alone can be exported: this one holds a memory, which no other machine could load")
    if (tpl.state !== "ready") throw invalid(`${ref} is not ready (${tpl.state})`)
    settleTransfers(tpl)
    return tpl
  }
  const same = (tpl: Template) => (tpl.export && tpl.export.state !== "failed" ? { format: tpl.export.manifest.format, manifest: tpl.export.manifest } : undefined)
  const going = same(find())
  if (going) return going
  // Every one before the first byte goes: a missing one must not leave the system disk sent alone.
  const to = perDisk(targets, disksIn(find()), "targets", checkTarget)
  const manifest = manifestOf(find(), await disksOf(find()))
  // Again after what was awaited: the same export may have come twice at once.
  const tpl = find()
  const begun = same(tpl)
  if (begun) return begun
  const names = [...to.keys()]
  const st: NonNullable<Template["export"]> = { state: "queued", disks: Object.fromEntries(names.map((n) => [n, { state: "queued", bytes: 0 }])), manifest }
  tpl.export = st
  save()
  const trace = background("sandbox.export_template", { "sandbox.template.ref": ref })
  start("export", ref, trace, () => (st.state === "done" ? { outcome: "ready" } : { outcome: "error", detail: st.error }), async (me) => {
    const t0 = performance.now()
    let disk = ""
    try {
      for (const name of names) {
        disk = name
        const d = st.disks[name]!
        st.state = d.state = "uploading"
        save()
        const sent = await sendDisk(ds.tpl(ref, partOf(name)), to.get(name)!, me.abort.signal, (n) => (d.bytes = n), (line) => console.warn(`[firecracker] export of ${ref}: disk ${name}, ${line}`))
        Object.assign(d, { ...sent, state: "done" })
        save()
      }
      st.state = "done"
      save()
      console.log(`[firecracker] ${ref} exported in ${ms(t0)} ms: ${names.map((n) => `${n} ${humanBytes(st.disks[n]!.bytes)}`).join(", ")}`)
    } catch (err) {
      endExport(st, `disk ${disk}: ${said(err)}`)
      save()
      console.error(`[firecracker] export of ${ref} failed: ${st.error}`)
    }
  })
  return { format: manifest.format, manifest, ...asyncTrace(trace.traceId) }
}

async function sendDisk(dataset: string, target: WriteTarget, signal: AbortSignal, onBytes: (n: number) => void, onFailed: (line: string) => void) {
  // Full, not an increment: the machine that reads it may never have seen what it is a clone of.
  const child = spawnChild("zfs", ["send", `${dataset}@ready`], { stdio: ["ignore", "pipe", "pipe"] })
  const done = exited(child, "zfs send")
  try {
    return await sendObject(child.stdout!, done, target, { mbPerS: transferRate(), signal, onBytes, onFailed })
  } finally {
    // Whatever stopped it: nothing of it is left running.
    child.kill("SIGKILL")
    await done.catch(() => {})
  }
}

export async function templateExportStatus({ ref }: { ref: string }): Promise<TemplateExportStatus> {
  const tpl = reg().templates[ref]
  if (tpl) settleTransfers(tpl)
  if (!tpl?.export) return { state: "none", disks: {} }
  const { manifest: _, ...st } = structuredClone(tpl.export)
  return st
}

// ── Import ──────────────────────────────────────────────────────────────────

/**
 * What an import leaves free in the pool: what a new box does, and never so little that the pool panic would pause boxes for
 * it (`poolPanic`).
 */
async function roomKept() {
  return Math.max(await poolReserve(), ((await poolSize()) * Math.max(PANIC_POOL_FREE_PCT, panicFirstPct() ?? 0)) / 100)
}
const gb = (n: number) => `${(n / GIB).toFixed(1)} GB`
async function assertFits(bytes: number) {
  const [free, kept] = [await poolFree(), await roomKept()]
  if (free !== undefined && (!free || free - bytes < kept)) throw new SandboxError(`no room in the machine's disk pool for ${gb(bytes)} of disks (${gb(free)} left, ${gb(kept)} kept)`, "capacity")
}
const LOOK_MS = 1_000

const digestOf = (manifest: TemplateManifest, from: Map<string, ImportSource>) =>
  createHash("sha256").update(JSON.stringify([manifest, [...from].map(([n, s]) => [n, s.bytes, s.sha256])])).digest("hex")

export async function importTemplate(input: { ref: string; manifest: TemplateManifest; sources: Record<string, ImportSource> }) {
  const ref = checkImportRef(input.ref)
  const manifest = checkManifest(input.manifest)
  const names = manifest.disks.map((d) => d.name)
  const from = perDisk(input.sources, names, "sources", checkSource)
  const digest = digestOf(manifest, from)
  /** True: it is there, or on its way. */
  const already = () => {
    assertStays(ref)
    const tpl = reg().templates[ref]
    if (!tpl) return false
    settleTransfers(tpl)
    if (!tpl.import) throw invalid(`${ref} is another template`)
    if (tpl.state === "error") return false
    if (tpl.import.digest !== digest) throw invalid(`${ref} is the import of another copy: delete it first, or take another ref`)
    return true
  }
  if (already()) return { ref }
  const size = manifest.disks.reduce((n, d) => n + d.usedBytes, 0)
  // With what those before it have still to write.
  await assertFits(size + [...live.values()].reduce((n, t) => n + (t.left ?? 0), 0))
  // Again after what was awaited, as an export.
  if (already()) return { ref }
  const { resources, volumes, volumeDisks } = manifest
  const old = reg().templates[ref]?.import?.disks ?? []
  const tpl: Template = {
    ref,
    // Of no box of this machine.
    handle: "",
    size: manifest.size,
    ...(resources ? { resources } : {}),
    ...(volumes ? { volumes } : {}),
    ...(volumeDisks ? { volumeDisks } : {}),
    kind: "disks",
    state: "pending",
    vmstate: "",
    mem: "",
    createdAt: new Date().toISOString(),
    // Those of a failed one before it too, should they still be there.
    import: { digest, disks: [...new Set([...names, ...old])] },
  }
  reg().templates[ref] = tpl
  save()
  const trace = background("sandbox.import_template", { "sandbox.template.ref": ref })
  start("import", ref, trace, () => (tpl.state === "ready" ? { outcome: "ready" } : { outcome: "error", detail: tpl.error }), (me) => receiveAll(tpl, manifest, from, me), size)
  return { ref, ...asyncTrace(trace.traceId) }
}

async function receiveAll(tpl: Template, manifest: TemplateManifest, from: Map<string, ImportSource>, me: Live) {
  const t0 = performance.now()
  const { ref } = tpl
  const { signal } = me.abort
  let watch: NodeJS.Timeout | undefined
  try {
    await clearDisks(tpl)
    await assertFits(me.left!)
    if (!(await exists(`${DATASET}/imports`))) await run("zfs", ["create", "-p", `${DATASET}/imports`])
    // What a disk says it takes is only what its sender says, and the boxes write meanwhile.
    let looking = false
    watch = setInterval(async () => {
      if (looking) return
      looking = true
      try {
        const [free, kept] = [await poolFree(), await roomKept()]
        if (free !== undefined && free < kept) me.abort.abort(new SandboxError(`stopped: the machine's disk pool is nearly full (${gb(free)} left, ${gb(kept)} kept)`, "capacity"))
      } catch {
        // Not known this time.
      } finally {
        looking = false
      }
    }, LOOK_MS)
    for (const { name, sizeBytes, usedBytes } of manifest.disks) {
      const source = from.get(name)!
      const before = me.left!
      await receiveDisk(ds.incoming(ref, partOf(name)), source, sizeBytes, signal, (n) => {
        detailOf.set(tpl, `receiving ${name}: ${humanBytes(n)} of ${humanBytes(source.bytes)}`)
        me.left = before - (usedBytes * n) / source.bytes
      })
      me.left = before - usedBytes
    }
    // All there, all checked. Each takes its name; the template is one only after the last.
    for (const { name } of manifest.disks) {
      signal.throwIfAborted()
      await rename(ds.incoming(ref, partOf(name)), ds.tpl(ref, partOf(name)))
    }
    signal.throwIfAborted()
    tpl.state = "ready"
    delete tpl.import!.left
    save()
    console.log(`[firecracker] ${ref} imported in ${ms(t0)} ms: ${manifest.disks.map((d) => `${d.name} ${humanBytes(d.usedBytes)}`).join(", ")}`)
  } catch (err) {
    Object.assign(tpl, { state: "error", error: said(signal.aborted ? signal.reason : err) })
    tpl.import!.left = true
    save()
    console.error(`[firecracker] import of ${ref} failed: ${tpl.error}`)
    clearInterval(watch)
    await clearImport(tpl)
  } finally {
    clearInterval(watch)
  }
}

/** How far an import is, for `templateStatus`. */
const detailOf = new WeakMap<Template, string>()
export const importDetail = (tpl: Template) => detailOf.get(tpl) ?? "waiting for its turn"

async function receiveDisk(dataset: string, source: ImportSource, sizeBytes: number, signal: AbortSignal, onBytes: (n: number) => void) {
  signal.throwIfAborted()
  // The name and its snapshot's are ours whatever the stream says. No `-F`, `-d` nor `-e`: nothing there is touched, no
  // name is taken from the stream. What the stream is was looked at before (`OneDisk`).
  const child = spawnChild("zfs", ["receive", "-u", `${dataset}@ready`], { stdio: ["pipe", "ignore", "pipe"] })
  const done = exited(child, "zfs receive")
  try {
    await receiveObject(source, child.stdin!, { mbPerS: transferRate(), signal, onBytes })
  } catch (err) {
    // It ended first: why is its own to say, all we saw is a closed pipe.
    const gone = !signal.aborted && !(err instanceof SandboxError) && /^(EPIPE|ECONNRESET|ERR_STREAM_(PREMATURE_CLOSE|DESTROYED))$/.test(String((err as { code?: unknown }).code))
    const why = gone ? await Promise.race([done.then(() => undefined, (e: unknown) => e), new Promise<undefined>((r) => void setTimeout(() => r(undefined), 2_000).unref())]) : undefined
    child.kill("SIGKILL")
    await done.catch(() => {})
    throw why ?? err
  }
  await done
  const rows = (await run("zfs", ["list", "-Hp", "-t", "all", "-o", "name,type,volsize", "-r", dataset])).trim().split("\n").map((l) => l.split("\t"))
  if (rows.length !== 2 || rows[0]![0] !== dataset || rows[0]![1] !== "volume" || rows[1]![0] !== `${dataset}@ready`) throw new TransferError("what was received is not one disk and its snapshot")
  if (Number(rows[0]![2]) !== sizeBytes) throw new TransferError(`the disk received is of ${rows[0]![2]} bytes, not the ${sizeBytes} of the manifest`)
}

/** A disk just received may still be open for a moment: udev looks at it. */
async function rename(from: string, to: string) {
  for (let i = 0; ; i++) {
    try {
      return void (await run("zfs", ["rename", from, to], { timeoutMs: 120_000 }))
    } catch (err) {
      if (i >= 20 || !/busy/i.test(err instanceof Error ? err.message : "")) throw err
      await new Promise((r) => setTimeout(r, 500))
    }
  }
}

/** What an import made, wherever it stopped: under `imports/`, or already in a template's name. Only for one that is not ready. */
export async function clearDisks(tpl: Template) {
  for (const name of tpl.import?.disks ?? []) for (const d of [ds.incoming(tpl.ref, partOf(name)), ds.tpl(tpl.ref, partOf(name))]) await clear(d)
}
/** Gone, whoever took it: a delete and a clean-up may meet on one. A `zfs` that cannot answer throws: what is left would be taken for gone. */
async function clear(dataset: string) {
  if (!(await held(dataset))) return
  await destroyDataset(dataset, { patient: true }).catch(async (err) => {
    if (await held(dataset)) throw err
  })
}
async function clearImport(tpl: Template) {
  try {
    await clearDisks(tpl)
    delete tpl.import!.left
    save()
  } catch (err) {
    console.warn(`[firecracker] ${tpl.ref}: what its import left stays for now (${said(err)})`)
  }
}

/** Every 10 min, and when a daemon starts: what a failed import could not take away, and whatever else is under `imports/`. */
export function sweepImports(): Promise<void> {
  // In the imports' lane: none is receiving meanwhile.
  return inLane("import", async () => {
    for (const tpl of Object.values(reg().templates)) if (tpl.import?.left && tpl.state === "error" && !live.has(`import:${tpl.ref}`)) await clearImport(tpl)
    if (!(await held(`${DATASET}/imports`))) return
    const names = (await run("zfs", ["list", "-H", "-o", "name", "-d", "1", "-r", `${DATASET}/imports`])).split("\n").map((l) => l.trim())
    for (const d of names) if (d.startsWith(`${DATASET}/imports/`)) await clear(d)
  })
}

/** At the start of a daemon, before anything else is asked of it. */
export function resumeTransfers() {
  for (const tpl of Object.values(reg().templates)) settleTransfers(tpl)
  void sweepImports()
}

// ── A template deleted as boxes are made from it ────────────────────────────

const making = new Map<string, Set<Promise<void>>>()
/** A create from `ref` has to clone its disks: a delete waits for that. Call what it gives back once they are cloned, or never will be. */
export function holdTemplate(ref: string): () => void {
  let release = () => {}
  const over = new Promise<void>((r) => (release = () => r()))
  const all = making.get(ref) ?? new Set()
  making.set(ref, all.add(over))
  return () => {
    all.delete(over)
    if (!all.size && making.get(ref) === all) making.delete(ref)
    release()
  }
}
export const clonesMade = async (ref: string) => void (await Promise.all(making.get(ref) ?? []))

/**
 * A template's `@ready` goes to a box cloned from it when the template goes (`zfs promote`): of no use there, it would keep every
 * block the box writes over. `readyOf` before the destroy, `dropReady` after. One that another box is still cloned from stays.
 */
export async function readyOf(dataset: string) {
  const out = await run("zfs", ["get", "-Hp", "-o", "value", "guid,clones", `${dataset}@ready`]).catch(() => "")
  const [guid, clones] = out.split("\n").map((l) => l.trim())
  return { guid, clones: (clones ?? "").split(",").filter((c) => c && c !== "-") }
}
export async function dropReady({ guid, clones }: Awaited<ReturnType<typeof readyOf>>) {
  if (!guid) return
  for (const c of clones) {
    const snaps = (await run("zfs", ["list", "-Hp", "-t", "snapshot", "-o", "name,guid", "-d", "1", c]).catch(() => "")).split("\n").map((l) => l.trim().split("\t"))
    for (const [name, id] of snaps) if (id === guid && name?.startsWith(`${c}@`)) await run("zfs", ["destroy", name]).catch(() => {})
  }
}

/** As after a restart of the daemon (a test's). */
export function resetTransfers() {
  // Those of a daemon that is no more: one that waited for its turn must not begin.
  for (const t of live.values()) t.abort.abort(new TransferError("stopped"))
  live.clear()
  making.clear()
  leavingTemplates.clear()
  lanes = { export: Promise.resolve(), import: Promise.resolve() }
}
