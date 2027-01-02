/**
 * The daemon's operations, on top of the engine: sandboxes by id or name, a create that waits until
 * the box answers, a fork that is one call, snapshots that can be started from, exec and files
 * through the guest agent.
 */

import { execFile } from "node:child_process"
import { isDeepStrictEqual } from "node:util"
import { engine, envInService, IMAGE_REF, registryOf, SandboxError, sizeOf, specOf, type Description, type ImportSource, type RegistryAuth, type Resources, type TemplateDisk, type TemplateManifest, type UpdateInput, type VolumeInput, type WriteTarget } from "../engine"
import { frame, T, type Exit, type Hello } from "../protocol"
import { agentRequest, dialAgent, waitAgent } from "./agent"
import { CREATE_TIMEOUT_MS, DEFAULT_SIZE } from "./config"
import { BOOTSTRAP } from "./guest"
import { db, newId, persist, tokenOf, type SandboxRecord, type SnapshotRecord } from "./store"

export const handleOf = (id: string) => `sbx-${id}`
/** What a snapshot of the disks waits for the guest's `sync`, at most. */
const SYNC_TIMEOUT_MS = 10_000
const NAME = /^[a-z0-9][a-z0-9-]{0,62}$/

export type SandboxView = SandboxRecord & Description & { handle: string }
export type SnapshotView = SnapshotRecord & { state: "pending" | "ready" | "error"; detail?: string; disks?: TemplateDisk[] }

export function find(idOrName: string): SandboxRecord {
  const s = db().sandboxes
  const r = s[idOrName] ?? Object.values(s).find((x) => x.name === idOrName)
  if (!r) throw new SandboxError(`no sandbox ${idOrName}`, "not_found")
  return r
}

export async function view(r: SandboxRecord): Promise<SandboxView> {
  const d = await engine.describe({ handle: handleOf(r.id) })
  inService(r, d)
  // The agent's own variables are not the caller's.
  const theirs = (names?: string[]) => names?.filter((k) => !isAgents(k))
  return { ...r, env: redact(r.env), handle: handleOf(r.id), ...d, ...(d.current ? { current: { ...d.current, env: theirs(d.current.env)! } } : {}) }
}

/**
 * The record follows what the engine has in service: an update is its own to apply, at whichever boot, and to take back.
 * A copy of the box is made from the record.
 */
function inService(r: SandboxRecord, d: Description) {
  const all = envInService(handleOf(r.id))
  if (!all || !d.current || d.state === "creating") return
  const env = Object.fromEntries(Object.entries(all).filter(([k]) => !isAgents(k)))
  const { cpus, memoryMib } = d.current.resources
  const preset = specOf({ size: d.current.size })
  const resources = { ...(r.resources?.diskGb != null ? { diskGb: r.resources.diskGb } : {}), ...(cpus !== preset.cpus ? { cpus } : {}), ...(memoryMib !== preset.memMib ? { memoryMib } : {}) }
  const moved = r.size !== d.current.size || specOf(r).cpus !== cpus || specOf(r).memMib !== memoryMib
  if (!moved && isDeepStrictEqual(env, r.env)) return
  r.env = env
  if (moved) {
    r.size = d.current.size
    if (Object.keys(resources).length) r.resources = resources
    else delete r.resources
  }
  persist()
}

/** Env values are the caller's secrets: names only, in every answer. */
const redact = (env: Record<string, string>) => Object.fromEntries(Object.keys(env).map((k) => [k, "…"]))

export async function list(): Promise<SandboxView[]> {
  return Promise.all(Object.values(db().sandboxes).map(view))
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** How often a box whose agent is waited for is looked at: it may have died, and no agent will answer then. */
const LOOK_MS = 1_000
/**
 * Its VMM is gone and nobody asked for that: an error, which says why. A kill is an `error` already; a guest's kernel that ends is
 * a clean exit, `stopped` as after a stop, and so is a kill whose record is not written yet: only `detail` tells them apart
 * (`settleIfDead`'s words, pinned by test/update.test.ts).
 */
function assertAlive(r: SandboxRecord, d: Description) {
  if (d.state === "error" || (d.state === "stopped" && d.detail?.includes("ended without being asked to"))) throw new SandboxError(`${r.name}: ${d.detail ?? "failed"}`)
}

/**
 * Until the box runs and its agent answers — or it fails, saying why; or the engine holds it paused (`frozen`). `orStopped`:
 * or someone stops or pauses it meanwhile, which is then its answer.
 */
export async function waitRunning(r: SandboxRecord, timeoutMs = CREATE_TIMEOUT_MS, orStopped = false): Promise<SandboxView> {
  const end = Date.now() + timeoutMs
  const handle = handleOf(r.id)
  for (;;) {
    const d = await engine.describe({ handle })
    assertAlive(r, d)
    if (d.state === "missing") throw new SandboxError(`${r.name} is gone`, "not_found")
    // Held paused by the engine: no agent answers until it resumes on its own. The answer says so, now.
    if (d.frozen) return view(r)
    if (d.state === "running") break
    if (orStopped && d.state === "stopped") return waitSettled(r)
    if (Date.now() > end) throw new SandboxError(`${r.name} is still ${d.state} (${d.detail ?? ""}) after ${Math.round(timeoutMs / 1000)} s`)
    await sleep(d.state === "creating" ? 250 : 100)
  }
  const over = new AbortController()
  const down = async () => {
    while (!over.signal.aborted) {
      await sleep(LOOK_MS)
      if (over.signal.aborted) return
      const d = await engine.describe({ handle })
      assertAlive(r, d)
      if (orStopped && d.state === "stopped") return "stopped" as const
    }
  }
  let first: unknown
  try {
    first = await Promise.race([waitAgent(handle, r.id, Math.max(5_000, end - Date.now()), over.signal), down()])
  } finally {
    over.abort()
  }
  const v = first === "stopped" ? await waitSettled(r) : await view(r)
  // Dead since its agent answered.
  assertAlive(r, v)
  return v
}

/** Until a stop or a pause is done (its RAM written): `describe` has no `transition` any more. */
export async function waitSettled(r: SandboxRecord, timeoutMs = 10 * 60_000): Promise<SandboxView> {
  const end = Date.now() + timeoutMs
  for (;;) {
    const v = await view(r)
    if (!v.transition || Date.now() > end) return v
    await sleep(100)
  }
}

/** Until a restart is over, and the box answers. One that did not take is an error, which says so: the box is back on what it had, or down. */
async function waitRestarted(r: SandboxRecord): Promise<SandboxView> {
  const v = await waitSettled(r, 3 * 60_000)
  const failed = v.updateFailed
  // Answered once it can be used again, as when it took.
  if (failed && v.state === "running") await waitRunning(r, 120_000).catch(() => {})
  if (failed) throw new SandboxError(`${r.name} did not ${failed.update ? "start with its new settings" : "restart"}: ${failed.reason}${v.state === "running" ? " — it runs with those it had" : ""}`)
  return waitRunning(r, 120_000, true)
}

/** `apply`: `restart` unless said otherwise. */
export type UpdateRequest = Partial<Omit<UpdateInput, "handle" | "sandboxId">>
export async function update(idOrName: string, req: UpdateRequest, wait: boolean) {
  const r = find(idOrName)
  for (const k of Object.keys(req.env ?? {})) {
    checkEnvName(k)
    if (isAgents(k)) throw new SandboxError(`${k} is the agent's`, "invalid")
  }
  // Not the engine's to take from a caller: the box is the path's.
  for (const k of ["handle", "sandboxId"]) if (k in req) throw new SandboxError(`${k}: cannot be updated`, "invalid")
  const done = await engine.update({ ...req, apply: req.apply ?? "restart", handle: handleOf(r.id) })
  // Not a sandbox as it is: what the call would have done.
  if (done.dryRun) return done
  if (done.resizeInGuest) await exec(r.id, { cmd: "true" }).catch(() => {})
  if (req.labels) {
    r.labels = { ...r.labels, ...req.labels }
    persist()
  }
  return done.restarting && wait ? waitRestarted(r) : view(r)
}

export async function restart(idOrName: string, req: { dropMemory?: boolean; dryRun?: boolean }, wait: boolean) {
  const r = find(idOrName)
  const done = await engine.restart({ handle: handleOf(r.id), dropMemory: req.dropMemory === true, dryRun: req.dryRun })
  if (done.dryRun) return done
  if (!wait) return view(r)
  return done.restarting ? waitRestarted(r) : waitRunning(r, 120_000)
}

export type CreateRequest = {
  image?: string
  name?: string
  size?: string
  /** Overrides of the size's CPU, memory and system disk, within the machine's `limits` (`GET /v1/sizes`). */
  resources?: Resources
  /** Data disks: `[{ name, size (GiB), mount, persist? }]`; absent or `[]`: the system disk alone. */
  volumes?: VolumeInput[]
  env?: Record<string, string>
  labels?: Record<string, string>
  /** A snapshot's id (or name), or a build's id. */
  from?: string
  /** A private image: its registry's credentials (`registry`: the image's when absent). Handed to the engine, kept nowhere. */
  registryAuth?: Partial<RegistryAuth>
  /** Answer once it runs and its agent answers (the default), or at once. */
  wait?: boolean
}

/** The engine's `registryAuth`, its registry the image's unless the caller named one. */
export const registryAuthOf = (image: string, auth: Partial<RegistryAuth> | undefined) =>
  auth && typeof auth === "object" ? ({ ...auth, registry: auth.registry ?? registryOf(image) } as RegistryAuth) : undefined

function checkName(name: string) {
  if (!NAME.test(name)) throw new SandboxError(`a name is lowercase letters, digits and dashes (${name})`, "invalid")
  if (Object.values(db().sandboxes).some((s) => s.name === name)) throw new SandboxError(`a sandbox is already named ${name}`, "invalid")
}

/** What the daemon puts in a box's env for its agent. */
const isAgents = (k: string) => k === "SPUNTO_SANDBOX_TOKEN" || k === "SPUNTO_SANDBOX_ID"

function checkEnv(env: Record<string, string> = {}) {
  for (const [k, v] of Object.entries(env)) {
    checkEnvName(k)
    if (typeof v !== "string") throw new SandboxError(`${k}: a value is a string`, "invalid")
  }
  return env
}
function checkEnvName(k: string) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new SandboxError(`not an environment variable name: ${k}`, "invalid")
  if (k === "SPUNTO_SANDBOX_TOKEN" || k.startsWith("SPUNTO_AGENT_")) throw new SandboxError(`${k} is the agent's`, "invalid")
}

/** The engine's ref of a snapshot or build — waited for while its memory is still being written. */
async function sourceOf(from: string): Promise<{ ref: string; image?: string; size?: string; env?: Record<string, string> }> {
  const snaps = db().snapshots
  const snap = snaps[from] ?? Object.values(snaps).find((s) => s.name === from)
  if (snap) {
    const end = Date.now() + 10 * 60_000
    for (;;) {
      const st = await engine.templateStatus({ ref: snap.ref })
      if (st.state === "ready") break
      if (st.state === "error") throw new SandboxError(`snapshot ${from}: ${st.detail}`)
      if (Date.now() > end) throw new SandboxError(`snapshot ${from} is still being written`)
      await sleep(200)
    }
    return { ref: snap.ref, image: snap.image, size: snap.size, env: snap.env }
  }
  const build = db().builds[from]
  if (build) return { ref: build.ref, image: build.image, size: build.size }
  throw new SandboxError(`no snapshot or build ${from}`, "not_found")
}

export async function create(req: CreateRequest): Promise<SandboxView> {
  const source = req.from ? await sourceOf(req.from) : undefined
  const image = req.image ?? source?.image
  if (!image) throw new SandboxError("an image, please (ubuntu:24.04, node:24, ghcr.io/…)", "invalid")
  const id = newId()
  const name = req.name ?? id
  checkName(name)
  const env = { ...(source?.env ?? {}), ...checkEnv(req.env) }
  const size = sizeOf(req.size ?? source?.size ?? DEFAULT_SIZE).id
  if (req.size && req.size !== size) throw new SandboxError(`no size ${req.size} (nano, micro, small, default, large, xlarge)`, "invalid")
  const r: SandboxRecord = { id, name, image, size, ...(req.resources ? { resources: req.resources } : {}), env, ...(req.labels ? { labels: req.labels } : {}), ...(req.from ? { from: req.from } : {}), createdAt: new Date().toISOString() }
  db().sandboxes[id] = r
  persist()
  try {
    const registryAuth = registryAuthOf(image, req.registryAuth)
    await engine.create({ sandboxId: id, name, image, size, ...(req.resources ? { resources: req.resources } : {}), ...(req.volumes ? { volumes: req.volumes } : {}), env: { ...env, SPUNTO_SANDBOX_TOKEN: tokenOf(id), SPUNTO_SANDBOX_ID: id }, bootstrap: BOOTSTRAP, labels: { "sbx.name": name, ...req.labels }, from: source?.ref, ...(registryAuth ? { registryAuth } : {}) })
  } catch (err) {
    delete db().sandboxes[id]
    persist()
    throw err
  }
  return req.wait === false ? view(r) : waitRunning(r)
}

/**
 * A copy of a running sandbox, processes and memory included: the source paused for as short as
 * the engine can (only what it dirtied since its last snapshot is written), then one create from it.
 */
export async function fork(idOrName: string, req: { name?: string; wait?: boolean } = {}): Promise<SandboxView & { pauseMs?: number }> {
  const src = find(idOrName)
  if (req.name) checkName(req.name)
  const f = await engine.fork({ handle: handleOf(src.id) })
  await view(src)
  const id = newId()
  const name = req.name ?? id
  const r: SandboxRecord = { id, name, image: src.image, size: src.size, env: src.env, ...(src.labels ? { labels: src.labels } : {}), from: `fork:${src.id}`, createdAt: new Date().toISOString() }
  db().sandboxes[id] = r
  persist()
  try {
    await engine.create({ sandboxId: id, name, image: src.image, size: src.size, env: { ...src.env, SPUNTO_SANDBOX_TOKEN: tokenOf(id), SPUNTO_SANDBOX_ID: id }, bootstrap: BOOTSTRAP, labels: { "sbx.name": name, ...src.labels }, from: f.ref })
  } catch (err) {
    delete db().sandboxes[id]
    persist()
    await engine.deleteTemplate({ ref: f.ref }).catch(() => {})
    throw err
  }
  const v = req.wait === false ? await view(r) : await waitRunning(r)
  return { ...v, pauseMs: f.pauseMs }
}

/** Has the guest write its page cache to its disks; false when it did not say so in time (its agent may be stuck: not waited for). */
async function guestSync(id: string): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), SYNC_TIMEOUT_MS)))
  const done = exec(id, { cmd: ["/.spunto/busybox", "sync"], cwd: "/" }).then((r) => r.exitCode === 0, () => false)
  return Promise.race([done, late]).finally(() => clearTimeout(timer))
}

export async function snapshot(idOrName: string, req: { name?: string; memory?: boolean; /** Disks-only snapshot: which volumes to keep (all by default). */ disks?: string[] } = {}): Promise<SnapshotView> {
  const src = find(idOrName)
  if (req.name && Object.values(db().snapshots).some((s) => s.name === req.name)) throw new SandboxError(`a snapshot is already named ${req.name}`, "invalid")
  const memory = req.memory !== false
  await view(src)
  // The disks alone, without what the guest still holds in memory: a file written seconds ago would be there, empty.
  // One that does not answer is copied all the same, and the answer says so.
  const synced = memory ? undefined : await guestSync(src.id)
  // A model (`fork({ model })`): kept for many copies, each taking its own identity in place.
  const made = memory ? await engine.fork({ handle: handleOf(src.id), model: true }) : await engine.snapshotDisks({ handle: handleOf(src.id), ...(req.disks ? { disks: req.disks } : {}) })
  const s: SnapshotRecord = { id: newId("snap-"), ref: made.ref, sandboxId: src.id, ...(req.name ? { name: req.name } : {}), image: src.image, size: src.size, env: src.env, kind: memory ? "memory" : "disks", ...(synced === undefined ? {} : { synced }), createdAt: new Date().toISOString() }
  db().snapshots[s.id] = s
  persist()
  return snapshotView(s)
}

export async function snapshotView(s: SnapshotRecord): Promise<SnapshotView> {
  const st = await engine.templateStatus({ ref: s.ref })
  return { ...s, env: redact(s.env), state: st.state, ...(st.detail ? { detail: st.detail } : {}), ...(st.disks ? { disks: st.disks } : {}) }
}

/** The engine's, and the image its sandboxes are made with. Their variables are not in it: given again at the create. */
export type SnapshotManifest = TemplateManifest & { image: string }

export async function exportSnapshot(idOrName: string, req: { targets?: Record<string, WriteTarget> } = {}) {
  const s = findSnapshot(idOrName)
  const { format, manifest } = await engine.exportTemplate({ ref: s.ref, targets: req.targets as Record<string, WriteTarget> })
  return { format, manifest: { ...manifest, image: s.image } satisfies SnapshotManifest }
}
export const snapshotExport = (idOrName: string) => engine.templateExportStatus({ ref: findSnapshot(idOrName).ref })

export async function importSnapshot(req: { name?: string; manifest?: SnapshotManifest; sources?: Record<string, ImportSource> } = {}): Promise<SnapshotView> {
  const { image, ...manifest } = req.manifest && typeof req.manifest === "object" ? req.manifest : ({} as Partial<SnapshotManifest>)
  const taken = () => {
    if (req.name !== undefined && (typeof req.name !== "string" || !req.name)) throw new SandboxError("name: a string", "invalid")
    if (req.name && Object.values(db().snapshots).some((s) => s.name === req.name)) throw new SandboxError(`a snapshot is already named ${req.name}`, "invalid")
  }
  taken()
  const id = newId("snap-")
  if (!manifest.format) throw new SandboxError("manifest: the one the export answered, please", "invalid")
  if (typeof image !== "string" || !IMAGE_REF.test(image)) throw new SandboxError("manifest: image is the one of the sandbox it was taken from", "invalid")
  const { ref } = await engine.importTemplate({ ref: `imp-${id}`, manifest: manifest as TemplateManifest, sources: req.sources as Record<string, ImportSource> })
  const s: SnapshotRecord = { id, ref, sandboxId: "", imported: true, ...(req.name ? { name: req.name } : {}), image, size: manifest.size!, env: {}, kind: "disks", createdAt: new Date().toISOString() }
  try {
    taken()
  } catch (err) {
    await engine.deleteTemplate({ ref })
    throw err
  }
  db().snapshots[s.id] = s
  persist()
  return snapshotView(s)
}

export function findSnapshot(idOrName: string): SnapshotRecord {
  const s = db().snapshots
  const r = s[idOrName] ?? Object.values(s).find((x) => x.name === idOrName)
  if (!r) throw new SandboxError(`no snapshot ${idOrName}`, "not_found")
  return r
}

export async function deleteSnapshot(idOrName: string) {
  const s = findSnapshot(idOrName)
  await engine.deleteTemplate({ ref: s.ref })
  delete db().snapshots[s.id]
  persist()
}

export async function destroy(idOrName: string) {
  const r = find(idOrName)
  await engine.destroy({ handle: handleOf(r.id) })
  delete db().sandboxes[r.id]
  persist()
}

/** exec, buffered: what a script or an SDK call wants. Output capped at `max` bytes each (the rest dropped, and said). */
export async function exec(
  idOrName: string,
  req: { cmd: string | string[]; env?: Record<string, string>; cwd?: string; user?: string; stdin?: string; timeoutMs?: number; detach?: boolean },
  max = 16 * 1024 * 1024,
): Promise<{ exitCode: number; signal?: string; stdout: string; stderr: string; truncated?: boolean; pid?: number; log?: string; durationMs: number }> {
  const r = find(idOrName)
  const cmd = typeof req.cmd === "string" ? ["/bin/sh", "-c", req.cmd] : req.cmd
  if (!Array.isArray(cmd) || !cmd.length || cmd.some((c) => typeof c !== "string")) throw new SandboxError("cmd: a string (run by /bin/sh -c) or an array of strings", "invalid")
  const out: Buffer[] = []
  const err: Buffer[] = []
  let size = 0
  let truncated = false
  const keep = (into: Buffer[]) => (b: Buffer) => {
    if (size + b.length > max) return void (truncated = true)
    size += b.length
    into.push(b)
  }
  const t0 = Date.now()
  const hello: Hello = { op: "exec", cmd, ...(req.env ? { env: checkEnv(req.env) } : {}), ...(req.cwd ? { cwd: req.cwd } : {}), ...(req.user ? { user: req.user } : {}), ...(req.detach ? { detach: true } : {}) }
  const stream = dialAgent(handleOf(r.id))
  let timer: NodeJS.Timeout | undefined
  const running = agentRequest(handleOf(r.id), r.id, hello, {
    ready: () => {
      if (req.stdin !== undefined) stream.write(frame(T.data, Buffer.from(req.stdin)))
      stream.write(frame(T.close))
    },
    stdout: keep(out),
    stderr: keep(err),
  }, stream)
  if (req.timeoutMs) timer = setTimeout(() => stream.write(frame(T.signal, { signal: "SIGKILL" })), req.timeoutMs)
  let exit: Exit
  try {
    exit = await running
  } finally {
    clearTimeout(timer)
  }
  return {
    exitCode: exit.code,
    ...(exit.signal ? { signal: exit.signal } : {}),
    stdout: Buffer.concat(out).toString("utf8"),
    stderr: Buffer.concat(err).toString("utf8"),
    ...(truncated ? { truncated } : {}),
    ...(exit.pid ? { pid: exit.pid } : {}),
    ...(exit.log ? { log: exit.log as string } : {}),
    durationMs: Date.now() - t0,
  }
}

/** The box's serial console, from the journal: the kernel, the init, what the bootstrap said. */
export function logs(idOrName: string, lines = 200): Promise<string> {
  const r = find(idOrName)
  return new Promise((resolve, reject) =>
    execFile("journalctl", ["-u", `spunto-fc-${handleOf(r.id)}`, "-n", String(Math.min(Math.max(1, lines), 10_000)), "--no-pager", "-o", "cat"], { maxBuffer: 16 * 1024 * 1024 }, (e, out, stderr) =>
      e ? reject(new SandboxError(`journalctl: ${stderr || e.message}`)) : resolve(out),
    ),
  )
}
