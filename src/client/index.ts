/**
 * @spunto/sandbox — the TypeScript SDK of Spunto Sandbox: microVMs on your own machine, from Node.
 *
 *   import { Sandbox } from "@spunto/sandbox"
 *   const box = await Sandbox.create({ image: "node:24" })
 *   const { stdout } = await box.exec("node -v")
 *   await box.pause()             // RAM kept, nothing running
 *   await box.resume()            // same processes, back in milliseconds
 *   const copy = await box.fork() // a second box, same memory
 *
 * It talks to the daemon (`spunto-sandboxd`) on its unix socket — `/run/spunto-sandbox.sock`, which
 * root and the `spunto-sandbox` group may use — or over TCP: `SBX_HOST=http://host:7070` and
 * `SBX_TOKEN`. Node 22 or later.
 */

import http, { type IncomingMessage } from "node:http"
import https from "node:https"
import { Duplex } from "node:stream"
import { frame, FrameReader, json, T, type Exit, type Hello } from "../protocol"

export type { Exit, Hello } from "../protocol"

export type ClientOptions = {
  /** `unix:///run/spunto-sandbox.sock` (the default), or `http(s)://host:port`. */
  host?: string
  /** For a TCP host: the daemon's `SBX_API_TOKEN`. */
  token?: string
}

export class SandboxApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
    /**
     * Of a `restart` or an `update` refused for now (409), not for what was asked. `busy`: ask again. `paused`: resume it, or
     * ask with `dropMemory`. `frozen`: the machine's nearly full disk holds it, until it resumes on its own.
     */
    readonly reason?: "busy" | "paused" | "frozen",
  ) {
    super(message)
  }
}

export type SandboxInfo = {
  id: string
  name: string
  image: string
  size: string
  handle: string
  state: "creating" | "running" | "stopped" | "missing" | "error"
  detail?: string
  transition?: "pausing" | "stopping" | "restarting"
  /** Why its VMM ended on its own, when known (`oom_killed`: the kernel's OOM killer); with `reasonAt`. Ignore values you do not know. */
  reason?: "oom_killed"
  reasonAt?: string
  ram?: "saved" | "none"
  /**
   * The engine holds the box paused, for now, whatever was asked of it; `state` still says `running`. `pool_full`: the
   * machine's disk pool is nearly full (the pool panic). It resumes on its own, nothing is to be done. Ignore the value,
   * not the hold, when you do not know it.
   */
  frozen?: "pool_full"
  /** Since when (ISO 8601), with `frozen`. */
  frozenAt?: string
  /** Names only: values never leave the daemon. */
  env: Record<string, string>
  labels?: Record<string, string>
  from?: string
  createdAt: string
  timings?: Record<string, number>
  /** How many times its microVM was started. */
  starts?: number
  /** What it runs with: the names of its variables, never a value. */
  current?: { size: string; resources: { cpus: number; memoryMib: number }; env: string[] }
  /** What waits for its next cold boot (`update`). Absent: nothing. */
  pending?: PendingUpdate
  /** Why the last update, or restart, did not take. It runs with what it had before. */
  updateFailed?: { at: string; reason: string; update?: PendingUpdate }
  /** How long the call took, on the daemon (start, pause, stop, restart, update, fork). */
  tookMs?: number
  /** A fork: how long its source was paused. */
  pauseMs?: number
}

/** A change not in service yet: names, never a value. `env` has all the variables that change, `envRemoved` those that go. */
export type PendingUpdate = { since: string; size?: string; resources?: { cpus: number; memoryMib: number }; env?: string[]; envRemoved?: string[] }

export type UpdateOptions = {
  /** `restart` (the default): now, when it runs. `next-boot`: kept for its next start after a stop, nothing is stopped. */
  apply?: "restart" | "next-boot"
  /** Only the variables named change; null takes one away. */
  env?: Record<string, string | null>
  size?: string
  /** Replaces the size's CPU and memory. */
  resources?: { cpus?: number; memoryMib?: number }
  /** New sizes in GiB, by name (`root`, or a volume's): at once, and never smaller. */
  disks?: Record<string, number>
  /** Added to those it has, at once. */
  labels?: Record<string, string>
  /** A paused box: restarted all the same, its memory lost. */
  dropMemory?: boolean
}

/** What a `restart` or an `update` would do (`dryRun: true`). A yes keeps nothing: the memory may be taken before the real call. */
export type DryRun = {
  dryRun: true
  /** It would be restarted. False: it runs on, or stays stopped; for `restart`, it is stopped and would be started. */
  restarting: boolean
  /** An update: what would wait, or be taken by its restart. */
  pending?: PendingUpdate
  tookMs: number
}

export type SnapshotInfo = { id: string; name?: string; sandboxId: string; image: string; size: string; kind: "memory" | "disks"; state: "pending" | "ready" | "error"; detail?: string; /** Disks only: false when what the box wrote in the last seconds may be missing. */ synced?: boolean; /** It came from a bucket (`snapshots.import`); `sandboxId` is then empty. */ imported?: true; /** Disks only, once ready: what an export of it sends, one object each. */ disks?: SnapshotDisk[]; createdAt: string }

/** `maxBytes`: what the exported object can be at most. Sign enough parts for that. */
export type SnapshotDisk = { name: string; sizeGb: number; usedBytes: number; maxBytes: number }

/** Where a disk is sent: an S3 multipart upload (a signed address per part, in order), or a GCS resumable session. */
export type ExportTarget = { kind: "multipart"; uploadId: string; partSize: number; parts: string[] } | { kind: "resumable"; url: string }

/** What a copy is, beside its disks' bytes: keep it with them, an import takes it back. None of the sandbox's variables is in it. */
export type SnapshotManifest = {
  format: "firecracker-zfs"
  version: 1
  image: string
  size: string
  resources?: { cpus?: number; memoryMib?: number; diskGb?: number }
  volumes?: { name: string; sizeGb: number; mount: string; persist: "box" | "keep" }[]
  volumeDisks?: string[]
  disks: { name: string; sizeBytes: number; usedBytes: number }[]
}

export type TransferState = "queued" | "uploading" | "done" | "failed"
/** `done`: all of it was sent. Completing each multipart upload with its `parts`, and checking the object, is yours. */
export type SnapshotExport = {
  state: TransferState | "none"
  error?: string
  /** By name. `bytes`, `sha256`: of the object as it was sent. */
  disks: Record<string, { state: TransferState; bytes: number; sha256?: string; parts?: { partNumber: number; etag: string }[] }>
}

/** Where a disk is read from, with the `bytes` and `sha256` its export said. */
export type ImportSource = { url: string; headers?: Record<string, string>; bytes: number; sha256: string }

export type CreateOptions = {
  /** Any OCI image: `ubuntu:24.04`, `node:24`, `ghcr.io/you/image@sha256:…`. Not needed with `from`. */
  image?: string
  name?: string
  /** `nano` (1/4 vCPU, 512 MB), `micro` (1/2, 1 GB), `small` (1, 2 GB), `default` (2, 4), `large` (4, 8), `xlarge` (8, 16). */
  size?: string
  /** Replaces the size's CPU, memory, system disk (GiB), field by field, within the machine's `limits` (`GET /v1/sizes`). */
  resources?: { cpus?: number; memoryMib?: number; diskGb?: number }
  /** Data disks, mounted by the box's bootstrap. Absent or `[]`: the system disk alone. */
  volumes?: { name: string; size: number; mount: string; persist?: "box" | "keep" }[]
  env?: Record<string, string>
  labels?: Record<string, string>
  /** A snapshot (id or name) or a build to start from. */
  from?: string
  /**
   * A private image: its registry's credentials, as `docker login` takes them (`registry`: the
   * image's when absent). Asked of the registry at every create; kept nowhere.
   */
  registryAuth?: RegistryAuth
}

/** Artifact Registry: `{ username: "oauth2accesstoken", password: <gcloud auth print-access-token> }`; GHCR: a user and a token. */
export type RegistryAuth = { registry?: string; username: string; password: string }

export type ExecOptions = {
  env?: Record<string, string>
  /** `/workspace` by default. */
  cwd?: string
  /** A user of the box's /etc/passwd; root by default. */
  user?: string
  /** What the command reads on its stdin. */
  stdin?: string
  /** Killed (SIGKILL) after this long. */
  timeoutMs?: number
}

export type ExecResult = { exitCode: number; signal?: string; stdout: string; stderr: string; truncated?: boolean; durationMs: number }

function defaults(): Required<Pick<ClientOptions, "host">> & ClientOptions {
  return { host: process.env.SBX_HOST || "unix:///run/spunto-sandbox.sock", token: process.env.SBX_TOKEN }
}

/** The daemon's API, as calls. One per daemon; `Sandbox` uses a default one (`SBX_HOST`, `SBX_TOKEN`). */
export class SandboxClient {
  readonly host: string
  private readonly token?: string
  constructor(opts: ClientOptions = {}) {
    const d = defaults()
    this.host = opts.host ?? d.host
    this.token = opts.token ?? d.token
  }

  private target(path: string): http.RequestOptions & { lib: typeof http | typeof https } {
    // No keep-alive on the socket: a script that is done exits at once (a connection costs nothing there).
    if (this.host.startsWith("unix://")) return { lib: http, socketPath: this.host.slice("unix://".length), path, agent: false }
    const u = new URL(this.host)
    return { lib: u.protocol === "https:" ? https : http, hostname: u.hostname, port: u.port, path: `${u.pathname.replace(/\/$/, "")}${path}` }
  }

  private headers(extra: Record<string, string> = {}) {
    return { ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}), ...extra }
  }

  /** The raw response of a call (a file being read, a log). */
  raw(method: string, path: string, body?: Buffer | string | NodeJS.ReadableStream, headers: Record<string, string> = {}): Promise<IncomingMessage> {
    const { lib, ...opts } = this.target(path)
    return new Promise((resolve, reject) => {
      const req = lib.request({ ...opts, method, headers: this.headers(headers) }, resolve)
      req.on("error", (err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT" || err.code === "ECONNREFUSED") reject(new SandboxApiError(`spunto-sandboxd is not running at ${this.host} (systemctl status spunto-sandboxd)`, 0, "unreachable"))
        else if (err.code === "EACCES") reject(new SandboxApiError(`not allowed to use ${this.host}: run as root, or join the spunto-sandbox group`, 0, "forbidden"))
        else reject(err)
      })
      if (body && typeof body === "object" && "pipe" in body) (body as NodeJS.ReadableStream).pipe(req)
      else req.end(body)
    })
  }

  async call<T = any>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.raw(method, path, body === undefined ? undefined : JSON.stringify(body), body === undefined ? {} : { "Content-Type": "application/json" })
    const chunks: Buffer[] = []
    for await (const c of res) chunks.push(c as Buffer)
    const text = Buffer.concat(chunks).toString("utf8")
    let parsed: any
    try {
      parsed = text ? JSON.parse(text) : undefined
    } catch {
      parsed = text
    }
    if ((res.statusCode ?? 500) >= 300) {
      const e = parsed?.error
      throw new SandboxApiError(e?.message ?? `HTTP ${res.statusCode}`, res.statusCode ?? 500, e?.code ?? "error", e?.reason)
    }
    return parsed as T
  }

  /**
   * A stream to a box's guest agent (an upgraded connection): its hello sent, frames both ways.
   * What `Sandbox.spawn`, `shell` and `connect` are made of.
   */
  attach(id: string, hello: Hello): Promise<Duplex> {
    const { lib, ...opts } = this.target(`/v1/sandboxes/${encodeURIComponent(id)}/attach`)
    return new Promise((resolve, reject) => {
      const req = lib.request({ ...opts, method: "POST", headers: this.headers({ Connection: "Upgrade", Upgrade: "sbx-agent/1" }) })
      req.on("upgrade", (_res, socket, head) => {
        if (head.length) socket.unshift(head)
        socket.write(frame(T.hello, hello))
        resolve(socket)
      })
      req.on("response", async (res) => {
        const chunks: Buffer[] = []
        for await (const c of res) chunks.push(c as Buffer)
        let msg = `HTTP ${res.statusCode}`
        try {
          msg = JSON.parse(Buffer.concat(chunks).toString()).error.message
        } catch {}
        reject(new SandboxApiError(msg, res.statusCode ?? 500, "attach"))
      })
      req.on("error", reject)
      req.end()
    })
  }
}

let shared: SandboxClient | null = null
const client = (c?: SandboxClient) => c ?? (shared ??= new SandboxClient())
const path = (id: string, rest = "") => `/v1/sandboxes/${encodeURIComponent(id)}${rest}`

/** A process running in a box, streamed: `stdout`/`stderr` events, `write` to its stdin, `wait()` for its exit. */
export class SandboxProcess {
  private readonly listeners = { stdout: [] as ((b: Buffer) => void)[], stderr: [] as ((b: Buffer) => void)[] }
  readonly exited: Promise<Exit>
  pid?: number
  constructor(private readonly stream: Duplex) {
    const reader = new FrameReader()
    this.exited = new Promise((resolve, reject) => {
      let done = false
      stream.on("data", (c: Buffer) => {
        // Frames come from the box: one too big or not JSON ends this process, not the program using the SDK.
        try {
          for (const f of reader.push(c)) {
            if (f.type === T.ready) this.pid = json(f.payload).pid
            else if (f.type === T.stdout) this.listeners.stdout.forEach((l) => l(f.payload))
            else if (f.type === T.stderr) this.listeners.stderr.forEach((l) => l(f.payload))
            else if (f.type === T.exit) {
              const exit = json<Exit>(f.payload)
              done = true
              resolve(exit)
              stream.destroy()
            } else if (f.type === T.error) {
              const { message } = json(f.payload)
              done = true
              reject(new Error(String(message)))
              stream.destroy()
            }
          }
        } catch (err) {
          if (!done) ((done = true), reject(err))
          stream.destroy()
        }
      })
      stream.on("close", () => done || reject(new Error("the connection to the sandbox closed before the process ended")))
      stream.on("error", (err) => done || ((done = true), reject(err)))
    })
    this.exited.catch(() => {})
  }
  on(event: "stdout" | "stderr", fn: (b: Buffer) => void) {
    this.listeners[event].push(fn)
    return this
  }
  write(data: string | Buffer) {
    this.stream.write(frame(T.data, Buffer.isBuffer(data) ? data : Buffer.from(data)))
  }
  /** The end of its stdin. */
  end() {
    this.stream.write(frame(T.close))
  }
  resize(rows: number, cols: number) {
    this.stream.write(frame(T.resize, { rows, cols }))
  }
  kill(signal = "SIGTERM") {
    this.stream.write(frame(T.signal, { signal }))
  }
  wait() {
    return this.exited
  }
}

/** A sandbox: a microVM on the daemon's machine. */
export class Sandbox {
  private constructor(
    public info: SandboxInfo,
    private readonly c: SandboxClient,
  ) {}

  get id() {
    return this.info.id
  }
  get name() {
    return this.info.name
  }
  get state() {
    return this.info.state
  }

  /** A new box, once it runs and its agent answers: seconds, the first pull of an image aside. */
  static async create(opts: CreateOptions & { client?: SandboxClient }): Promise<Sandbox> {
    const { client: given, ...body } = opts
    const c = client(given)
    return new Sandbox(await c.call<SandboxInfo>("POST", "/v1/sandboxes", body), c)
  }
  static async get(idOrName: string, opts: { client?: SandboxClient } = {}): Promise<Sandbox> {
    const c = client(opts.client)
    return new Sandbox(await c.call<SandboxInfo>("GET", path(idOrName)), c)
  }
  static async list(opts: { client?: SandboxClient } = {}): Promise<Sandbox[]> {
    const c = client(opts.client)
    return (await c.call<SandboxInfo[]>("GET", "/v1/sandboxes")).map((i) => new Sandbox(i, c))
  }

  /** Read its state again. */
  async refresh() {
    this.info = await this.c.call<SandboxInfo>("GET", path(this.id))
    return this
  }

  /** Run a command and wait for it: a string goes to `/bin/sh -c`, an array is run as it is. */
  async exec(cmd: string | string[], opts: ExecOptions = {}): Promise<ExecResult> {
    return this.c.call<ExecResult>("POST", path(this.id, "/exec"), { cmd, ...opts })
  }

  /** Start a command that outlives the call (a server, a watcher): its output in `log`, inside the box. */
  async background(cmd: string | string[], opts: Omit<ExecOptions, "stdin" | "timeoutMs"> = {}): Promise<{ pid: number; log: string }> {
    const r = await this.c.call<{ pid: number; log: string }>("POST", path(this.id, "/exec"), { cmd, ...opts, detach: true })
    return { pid: r.pid, log: r.log }
  }

  /** Run a command, streamed: its output as it comes, its stdin yours. `tty` for a terminal of that size. */
  async spawn(cmd: string | string[], opts: Omit<ExecOptions, "stdin" | "timeoutMs"> & { tty?: { rows: number; cols: number } } = {}): Promise<SandboxProcess> {
    const argv = typeof cmd === "string" ? ["/bin/sh", "-c", cmd] : cmd
    return new SandboxProcess(await this.c.attach(this.id, { op: "exec", cmd: argv, ...opts }))
  }

  /** A TCP connection to a port inside the box (its 127.0.0.1 by default): a duplex of its bytes. */
  async connect(port: number, host?: string): Promise<Duplex> {
    const s = await this.c.attach(this.id, { op: "connect", port, ...(host ? { host } : {}) })
    const reader = new FrameReader()
    let ready: () => void
    let failed: (e: Error) => void
    const opened = new Promise<void>((res, rej) => ((ready = res), (failed = rej)))
    const d = new Duplex({
      read() {},
      write(chunk, _e, cb) {
        s.write(frame(T.data, chunk), cb)
      },
      final(cb) {
        if (s.writableEnded || s.destroyed) return cb()
        s.write(frame(T.close), () => cb())
      },
      destroy(err, cb) {
        s.destroy()
        cb(err)
      },
    })
    s.on("data", (c: Buffer) => {
      // As in SandboxProcess: what the box sends fails this connection at worst.
      try {
        for (const f of reader.push(c)) {
          if (f.type === T.ready) ready()
          else if (f.type === T.stdout) d.push(f.payload)
          else if (f.type === T.exit) (d.push(null), s.destroy())
          else if (f.type === T.error) {
            const e = new Error(String(json(f.payload).message))
            failed(e)
            d.destroy(e)
          }
        }
      } catch (err) {
        failed(err as Error)
        d.destroy(err as Error)
        s.destroy()
      }
    })
    s.on("close", () => d.push(null))
    await opened
    return d
  }

  readonly files = {
    read: async (p: string): Promise<Buffer> => {
      const res = await this.c.raw("GET", `${path(this.id, "/files")}?path=${encodeURIComponent(p)}`)
      const chunks: Buffer[] = []
      for await (const ch of res) chunks.push(ch as Buffer)
      const body = Buffer.concat(chunks)
      if ((res.statusCode ?? 500) >= 300) throw new SandboxApiError(JSON.parse(body.toString()).error.message, res.statusCode ?? 500, "files")
      return body
    },
    write: async (p: string, data: string | Buffer | NodeJS.ReadableStream, opts: { mode?: string } = {}): Promise<{ bytes: number }> => {
      const q = `?path=${encodeURIComponent(p)}${opts.mode ? `&mode=${opts.mode}` : ""}`
      const res = await this.c.raw("PUT", `${path(this.id, "/files")}${q}`, typeof data === "string" ? Buffer.from(data) : data)
      const chunks: Buffer[] = []
      for await (const ch of res) chunks.push(ch as Buffer)
      const out = JSON.parse(Buffer.concat(chunks).toString())
      if ((res.statusCode ?? 500) >= 300) throw new SandboxApiError(out.error.message, res.statusCode ?? 500, "files")
      return { bytes: out.bytes }
    },
  }

  private async act(op: string, body?: unknown, wait = true) {
    this.info = await this.c.call<SandboxInfo>("POST", `${path(this.id, `/${op}`)}${wait ? "" : "?wait=false"}`, body ?? {})
    return this
  }
  /** Stop it keeping its memory: nothing runs, a `resume` brings every process back where it was. */
  pause(opts: { wait?: boolean } = {}) {
    return this.act("pause", undefined, opts.wait !== false)
  }
  /** Run it again: its RAM loaded after a pause, its disk booted after a stop. */
  resume() {
    return this.act("resume")
  }
  start() {
    return this.act("start")
  }
  /** Stop it, its disks kept and its memory dropped (a clean shutdown): a `start` boots it. */
  stop(opts: { wait?: boolean } = {}) {
    return this.act("stop", undefined, opts.wait !== false)
  }
  /** Stop it cleanly and boot it again, with what an `update` left waiting. A paused box is refused without `dropMemory`. `dryRun: true`: the same refusals, nothing done. */
  restart(opts: { dropMemory?: boolean; dryRun: true }): Promise<DryRun>
  restart(opts?: { dropMemory?: boolean; wait?: boolean; dryRun?: false }): Promise<this>
  restart(opts: { dropMemory?: boolean; wait?: boolean; dryRun?: boolean } = {}): Promise<this | DryRun> {
    const { wait, ...body } = opts
    if (body.dryRun) return this.c.call<DryRun>("POST", path(this.id, "/restart"), body)
    return this.act("restart", body, wait !== false)
  }
  /** Change its env, size, CPU, memory, disks or labels, with one restart at most. All is checked first: a refusal changes nothing. `dryRun: true`: only that. */
  update(opts: UpdateOptions & { dryRun: true }): Promise<DryRun>
  update(opts: UpdateOptions & { wait?: boolean; dryRun?: false }): Promise<this>
  update(opts: UpdateOptions & { wait?: boolean; dryRun?: boolean }): Promise<this | DryRun> {
    const { wait, ...body } = opts
    if (body.dryRun) return this.c.call<DryRun>("POST", path(this.id, "/update"), body)
    return this.act("update", body, wait !== false)
  }
  /** A second box with this one's memory and disks, as of now: same processes, its own identity. */
  async fork(opts: { name?: string } = {}): Promise<Sandbox> {
    return new Sandbox(await this.c.call<SandboxInfo>("POST", path(this.id, "/fork"), opts), this.c)
  }
  /** Keep this box as it is now, to start others from (`Sandbox.create({ from })`). `memory: false`: disks only, they boot. */
  async snapshot(opts: { name?: string; memory?: boolean; /** Disks only: which volumes to keep (all by default). */ disks?: string[] } = {}): Promise<SnapshotInfo> {
    return this.c.call<SnapshotInfo>("POST", path(this.id, "/snapshots"), opts)
  }
  /** Grow one disk — `root`, or a volume's name — to `gb`, running or not (never shrink). `grow()` only says the sizes. */
  async grow(opts: { disk?: string; gb?: number } = {}): Promise<{ disks: Record<string, number>; changed: boolean; running: boolean }> {
    return this.c.call("POST", path(this.id, "/grow"), opts)
  }
  /** Its serial console: the kernel, the init, the bootstrap. */
  async logs(lines = 200): Promise<string> {
    const res = await this.c.raw("GET", `${path(this.id, "/logs")}?lines=${lines}`)
    const chunks: Buffer[] = []
    for await (const ch of res) chunks.push(ch as Buffer)
    return Buffer.concat(chunks).toString()
  }
  /** What it uses, as the host measures it: CPU time, memory, network and disk counters. */
  async usage() {
    return this.c.call("GET", path(this.id, "/usage"))
  }
  async destroy() {
    await this.c.call("DELETE", path(this.id))
  }
}

export const snapshots = {
  list: (c?: SandboxClient) => client(c).call<SnapshotInfo[]>("GET", "/v1/snapshots"),
  get: (id: string, c?: SandboxClient) => client(c).call<SnapshotInfo>("GET", `/v1/snapshots/${encodeURIComponent(id)}`),
  delete: (id: string, c?: SandboxClient) => client(c).call("DELETE", `/v1/snapshots/${encodeURIComponent(id)}`),
  /** Send a copy of the disks to a bucket, one object per disk. Answers at once: `exportStatus` follows it. */
  export: (id: string, targets: Record<string, ExportTarget>, c?: SandboxClient) => client(c).call<{ format: "firecracker-zfs"; manifest: SnapshotManifest }>("POST", `/v1/snapshots/${encodeURIComponent(id)}/export`, { targets }),
  exportStatus: (id: string, c?: SandboxClient) => client(c).call<SnapshotExport>("GET", `/v1/snapshots/${encodeURIComponent(id)}/export`),
  /** A snapshot from what an export sent, here or on another machine: `pending` until all of it is there and checked. Only from a bucket you trust. */
  import: (from: { name?: string; manifest: SnapshotManifest; sources: Record<string, ImportSource> }, c?: SandboxClient) => client(c).call<SnapshotInfo>("POST", "/v1/snapshots/import", from),
}
