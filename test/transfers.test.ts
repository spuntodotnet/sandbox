/**
 * A copy of disks to a bucket and back, on a pool held in memory: `zfs` is a few lines that keep datasets and speak
 * the head of a real stream, the bucket is a real HTTP server. What zfs itself does with a stream is only seen on a machine.
 */
import { createHash, randomBytes } from "node:crypto"
import { EventEmitter } from "node:events"
import { readFileSync } from "node:fs"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { PassThrough, Readable, Writable } from "node:stream"
import { pipeline } from "node:stream/promises"
import zlib from "node:zlib"
import { trace } from "@opentelemetry/api"
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

const GIB = 1024 ** 3
const T = "default/spunto/templates/"
const IN = "default/spunto/imports"

type Dataset = { type: string; volsize: number; data: Buffer; snaps: Set<string>; origin?: string }
const host = vi.hoisted(() => {
  const { mkdtempSync } = require("node:fs") as typeof import("node:fs")
  const { tmpdir } = require("node:os") as typeof import("node:os")
  process.env.SPUNTO_FC_STATE = mkdtempSync(`${tmpdir()}/fc-transfers-`)
  process.env.SPUNTO_FC_TRANSFER_MB_S = "0"
  return {
    pool: new Map<string, any>(),
    free: 100 * 1024 ** 3,
    commands: [] as string[],
    /** How `zfs send` ends, by dataset. */
    sendExit: new Map<string, number>(),
    /** Before a command is answered. */
    before: null as null | ((line: string) => unknown),
    /** `zfs` processes not ended yet. */
    running: new Set<{ args: string[]; kill: () => void }>(),
  }
})
const pool = host.pool as Map<string, Dataset>

/** The record every stream begins with. */
function begin(o: { hdr?: number; type?: number; flags?: number; from?: bigint; payload?: number; features?: bigint } = {}) {
  const b = Buffer.alloc(312)
  b.writeUInt32LE(o.payload ?? 0, 4)
  b.writeBigUInt64LE(0x2f5bacbacn, 8)
  b.writeBigUInt64LE(BigInt(o.hdr ?? 1) | ((o.features ?? 0n) << 2n), 16)
  b.writeUInt32LE(o.type ?? 3, 32)
  b.writeUInt32LE(o.flags ?? 12, 36)
  b.writeBigUInt64LE(o.from ?? 0n, 48)
  b.write("tank/some@ready", 56)
  return b
}
const streamOf = (d: Dataset) => Buffer.concat([begin(), Buffer.from(`${d.volsize}\n`), d.data])

vi.mock("node:child_process", async (original) => {
  const zfs = (args: string[]): string => {
    const last = args.at(-1)!
    const [name, snap] = last.split("@") as [string, string?]
    const there = () => {
      const d = host.pool.get(name)
      if (!d || (snap && !d.snaps.has(snap))) throw new Error(`cannot open '${last}': dataset does not exist`)
      return d
    }
    switch (args[0]) {
      case "list": {
        if (args.includes("name,type,volsize")) return `${name}\t${there().type}\t${there().volsize}\n${[...there().snaps].map((s) => `${name}@${s}\tsnapshot\t${there().volsize}\n`).join("")}`
        if (args.includes("clones")) return [...there().snaps].map((s) => `${[...host.pool].filter(([, d]) => d.origin === `${name}@${s}`).map(([n]) => n).join(",") || "-"}\n`).join("")
        if (args.includes("snapshot") && args.includes("name,guid")) return [...there().snaps].map((s) => `${name}@${s}\tguid-of-${s}\n`).join("")
        if (args.includes("snapshot")) return (there(), [...there().snaps].map((s) => `${name}@${s}\n`).join(""))
        if (args.includes("-r")) return (there(), [...host.pool.keys()].filter((n) => n === name || n.startsWith(`${name}/`)).join("\n"))
        return (there(), `${name}\n`)
      }
      case "get": {
        const prop = args[args.length - 2]!
        if (prop === "available") return `${host.free}\n`
        if (prop === "used") return `${1024 ** 3}\n`
        if (prop === "origin") return `${there().origin ?? "-"}\n`
        if (prop === "volblocksize") return "16384\n"
        if (prop === "guid,clones") return `guid-of-${snap}\n${(there(), [...host.pool].filter(([, d]) => d.origin === last).map(([n]) => n).join(",") || "-")}\n`
        return `${there().volsize}\n${there().data.length}\n${there().data.length}\n`
      }
      case "send":
        return `full\t${last}\t${there().data.length}\nsize\t${there().data.length}\n`
      case "create":
        host.pool.set(name, { type: "filesystem", volsize: 0, data: Buffer.alloc(0), snaps: new Set() })
        return ""
      case "clone": {
        const [from, s] = args.at(-2)!.split("@") as [string, string]
        const d = host.pool.get(from)
        if (!d?.snaps.has(s)) throw new Error(`cannot open '${args.at(-2)}': dataset does not exist`)
        host.pool.set(name, { ...d, snaps: new Set(), origin: `${from}@${s}` })
        return ""
      }
      case "promote": {
        const [from] = there().origin!.split("@")
        const source = host.pool.get(from!)!
        there().snaps = new Set([...source.snaps, ...there().snaps])
        source.snaps = new Set()
        for (const d of host.pool.values()) if (d !== there() && d.origin?.startsWith(`${from}@`)) d.origin = d.origin.replace(from!, name)
        source.origin = there().origin!.replace(from!, name)
        there().origin = undefined
        return ""
      }
      case "rename": {
        const d = host.pool.get(args[1]!)
        if (!d) throw new Error(`cannot open '${args[1]}': dataset does not exist`)
        if (host.pool.has(last)) throw new Error(`cannot rename: '${last}' exists`)
        host.pool.delete(args[1]!)
        host.pool.set(last, d)
        return ""
      }
      case "destroy":
        if ([...host.pool.values()].some((d) => (snap ? d.origin === last : d.origin?.startsWith(`${name}@`)))) throw new Error(`cannot destroy '${last}': snapshot has dependent clones`)
        if (snap) return (there(), host.pool.get(name).snaps.delete(snap), "")
        there()
        host.pool.delete(name)
        return ""
    }
    return ""
  }
  const execFile = (cmd: string, args: string[], _o: unknown, cb: (e: Error | null, out: string, err: string) => void) => {
    const line = `${cmd} ${args.join(" ")}`
    host.commands.push(line)
    void (async () => {
      await host.before?.(line)
      try {
        cb(null, cmd === "zfs" ? zfs(args) : "", "")
      } catch (err) {
        cb(err as Error, "", (err as Error).message)
      }
    })()
    return { stdin: { on() {}, end() {} } }
  }
  const spawn = (_cmd: string, args: string[]) => {
    const child = Object.assign(new EventEmitter(), { args, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: () => end(1) })
    host.commands.push(`zfs ${args.join(" ")}`)
    host.running.add(child)
    let over = false
    const end = (code: number, why = "") => {
      if (over) return true
      over = true
      child.stderr.end(why)
      setImmediate(() => (host.running.delete(child), child.emit("close", code)))
      return true
    }
    const [name, snap] = args.at(-1)!.split("@") as [string, string]
    if (args[0] === "send") {
      const d = host.pool.get(name)!
      const all = streamOf(d)
      Readable.from((function* () { for (let i = 0; i < all.length; i += 65536) yield all.subarray(i, i + 65536) })()).pipe(child.stdout)
      child.stdout.on("end", () => end(host.sendExit.get(name) ?? 0, "I/O error"))
      child.stdout.on("close", () => end(1))
    } else {
      // Begins to exist as it is received, as a real one.
      const got: Buffer[] = []
      child.stdin.on("data", (c: Buffer) => {
        if (!got.length) host.pool.set(name, { type: "volume", volsize: 0, data: Buffer.alloc(0), snaps: new Set() })
        got.push(c)
      })
      child.stdin.on("error", () => {})
      child.stdin.on("end", () => {
        if (over) return
        const all = Buffer.concat(got)
        const nl = all.indexOf("\n", 312)
        host.pool.set(name, { type: "volume", volsize: Number(all.subarray(312, nl)), data: all.subarray(nl + 1), snaps: new Set([snap]) })
        end(0)
      })
      const kill = child.kill
      child.kill = () => {
        // Cut before its end: zfs takes away what it had received.
        if (!over) host.pool.delete(name)
        return kill()
      }
    }
    return child
  }
  return { ...(await original<typeof import("node:child_process")>()), execFile, spawn }
})
vi.mock("../src/engine/host", async (original) => ({ ...(await original<typeof import("../src/engine/host")>()), ensureHost: async () => {} }))
vi.mock("../src/engine/vmm", async (original) => ({ ...(await original<typeof import("../src/engine/vmm")>()), stopVmm: async () => {}, coldBoot: async () => {} }))
vi.mock("../src/engine/admission", async (original) => ({ ...(await original<typeof import("../src/engine/admission")>()), assertMemoryRoom: async () => {} }))
vi.mock("../src/engine/zfs", async (original) => ({ ...(await original<typeof import("../src/engine/zfs")>()), waitDev: async () => {} }))

const { engine, _test } = await import("../src/engine")
const { reg, save, registryFile, resetRegistry, serial } = await import("../src/engine/registry")
const { checkImportRef, maxObjectBytes, resumeTransfers, resetTransfers, sweepImports } = await import("../src/engine/transfers")
const { Pacer, notOneDisk, said } = await import("../src/engine/transfer-io")
const { pruneDisks } = await import("../src/engine/prune")

// ── A bucket ────────────────────────────────────────────────────────────────

const SECRET = "X-Amz-Signature=s3cr3t"
const HEADER = "h3ad3r-s3cr3t"
const objects = new Map<string, Buffer>()
let requests: string[] = []
/** What it does instead of its work, when it answers true. */
let odd: null | ((req: IncomingMessage, res: ServerResponse) => unknown) = null
const bucket = createServer(async (req, res) => {
  const path = new URL(req.url!, "http://x").pathname
  requests.push(`${req.method} ${path}`)
  if (await odd?.(req, res)) return
  const body: Buffer[] = []
  try {
    for await (const c of req) body.push(c as Buffer)
  } catch {
    return
  }
  if (req.method === "PUT") {
    if (req.headers["content-range"]?.endsWith("/*")) return void res.writeHead(308, { range: `bytes=0-${/-(\d+)\//.exec(req.headers["content-range"])![1]}` }).end()
    objects.set(path, Buffer.concat(body))
    return void res.writeHead(200, { etag: `"${path}"` }).end()
  }
  const o = objects.get(path)
  if (!o) return void res.writeHead(404).end("<Error><Code>NoSuchKey</Code></Error>")
  res.writeHead(200, { "content-length": o.length }).end(o)
})
await new Promise<void>((r) => bucket.listen(0, "127.0.0.1", r))
const base = `http://127.0.0.1:${(bucket.address() as AddressInfo).port}`
const url = (name: string) => `${base}/${name}?${SECRET}`

const spans = new InMemorySpanExporter()
const printed: string[] = []
const fatal: unknown[] = []
const heard = (e: unknown) => void fatal.push(e)
beforeAll(() => {
  trace.setGlobalTracerProvider(new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(spans)] }))
  process.on("unhandledRejection", heard)
})
afterAll(() => {
  process.off("unhandledRejection", heard)
  bucket.closeAllConnections()
  bucket.close()
})

const { inspect } = await import("node:util")
/** Everything said anywhere by any test so far: looked at after each. */
const errors: unknown[] = []
beforeEach(() => {
  for (const k of ["log", "warn", "error"] as const) vi.spyOn(console, k).mockImplementation((...a) => void printed.push(a.map((x) => inspect(x, { depth: 9 })).join(" ")))
  pool.clear()
  pool.set("default/spunto", { type: "filesystem", volsize: 0, data: Buffer.alloc(0), snaps: new Set() })
  objects.clear()
  requests = []
  odd = null
  host.before = null
  host.free = 100 * GIB
  host.sendExit.clear()
  host.commands.length = 0
  Object.assign(reg(), { vms: {}, templates: {}, builds: {}, images: {} })
  resetTransfers()
})
afterEach(async () => {
  await vi.waitFor(() => expect([...host.running].map((c) => c.args.join(" "))).toEqual([]))
  expect(fatal).toEqual([])
  save()
  const all = [...printed, readFileSync(registryFile(), "utf8"), inspect(errors, { depth: 9 }), inspect(spans.getFinishedSpans().map((s) => [s.name, s.attributes, s.events, s.status]), { depth: 9, maxArrayLength: null })].join("\n")
  for (const s of ["s3cr3t", base]) expect(all.includes(s), `${s} was said somewhere`).toBe(false)
  vi.restoreAllMocks()
})

// ── A template, its export ──────────────────────────────────────────────────

const disk = (data: Buffer, volsize = GIB): Dataset => ({ type: "volume", volsize, data, snaps: new Set(["ready"]) })
function template(ref: string, disks: Record<string, Buffer> = { root: randomBytes(300_000), ws: randomBytes(100_000) }, more: object = {}) {
  for (const [part, data] of Object.entries(disks)) pool.set(`${T}${ref}-${part}`, disk(data))
  reg().templates[ref] = { ref, handle: "sbx-a", size: "small", kind: "disks", state: "ready", vmstate: "", mem: "", createdAt: new Date().toISOString(), ...more } as never
}
const multipart = (name: string, n = 20, partSize = 65_536) => ({ kind: "multipart" as const, uploadId: "u", partSize, parts: Array.from({ length: n }, (_, i) => url(`${name}.${i + 1}`)) })
const both = { root: multipart("root"), workspace: multipart("workspace") }
const assemble = (name: string) => Buffer.concat(Array.from({ length: 50 }, (_, i) => objects.get(`/${name}.${i + 1}`)).filter((b) => !!b))
const exported = (ref: string, state = "done") => vi.waitFor(async () => (expect((await engine.templateExportStatus({ ref })).state).toBe(state), engine.templateExportStatus({ ref })), 5000)
const settled = (ref: string) => vi.waitFor(async () => (expect((await engine.templateStatus({ ref })).state).not.toBe("pending"), engine.templateStatus({ ref })), 5000)
const sends = () => host.commands.filter((c) => /^zfs send default/.test(c))
const receives = () => host.commands.filter((c) => c.startsWith("zfs receive"))
const refused = async (p: Promise<unknown>, want: object) => {
  const err = await p.then(() => undefined, (e) => e)
  errors.push(err)
  expect(err).toMatchObject(want)
}
/** What systemd does to all a stopped daemon had started. */
const killed = async () => {
  for (const c of host.running) c.kill()
  await vi.waitFor(() => expect(host.running.size).toBe(0))
}
/** All a pool holds of an import. */
const left = (ref: string) => [...pool.keys()].filter((k) => k.includes(ref) || k.startsWith(`${IN}/`))

/** A template exported, and its objects as an import takes them. */
async function sent(ref = "dsk-a-1", disks?: Record<string, Buffer>, more?: object, targets: object = both) {
  template(ref, disks, more)
  const { manifest } = await engine.exportTemplate({ ref, targets: targets as never })
  const st = await exported(ref)
  const sources = Object.fromEntries(Object.entries(st.disks).map(([name, d]) => (objects.set(`/${name}`, assemble(name)), [name, { url: url(name), headers: { "x-key": HEADER }, bytes: d.bytes, sha256: d.sha256! }])))
  return { manifest, sources }
}
/** The same object with other bytes, said right: what only a look at the stream can tell. */
function instead(sources: Record<string, any>, name: string, stream: Buffer) {
  const o = zlib.zstdCompressSync(stream)
  objects.set(`/${name}`, o)
  return { ...sources, [name]: { ...sources[name], bytes: o.length, sha256: createHash("sha256").update(o).digest("hex") } }
}

describe("export", () => {
  it("sends each disk as one object, and says what each is", async () => {
    template("dsk-a-1")
    expect(await engine.templateStatus({ ref: "dsk-a-1" })).toMatchObject({ state: "ready", disks: [{ name: "root", sizeGb: 1, usedBytes: 300_000 }, { name: "workspace", sizeGb: 1, usedBytes: 100_000 }] })
    expect(await engine.templateExportStatus({ ref: "dsk-a-1" })).toEqual({ state: "none", disks: {} })
    const { format, manifest } = await engine.exportTemplate({ ref: "dsk-a-1", targets: both })
    expect({ format, manifest }).toEqual({
      format: "firecracker-zfs",
      manifest: { format: "firecracker-zfs", version: 1, size: "small", disks: [{ name: "root", sizeBytes: GIB, usedBytes: 300_000 }, { name: "workspace", sizeBytes: GIB, usedBytes: 100_000 }] },
    })
    const st = await exported("dsk-a-1")
    for (const [name, part] of [["root", "root"], ["workspace", "ws"]] as const) {
      const o = assemble(name)
      expect(st.disks[name]).toEqual({ state: "done", bytes: o.length, sha256: createHash("sha256").update(o).digest("hex"), parts: expect.any(Array) })
      expect(st.disks[name]!.parts).toHaveLength(Math.ceil(o.length / 65_536))
      expect(zlib.zstdDecompressSync(o).equals(streamOf(pool.get(`${T}dsk-a-1-${part}`)!))).toBe(true)
    }
    // Done: it stays so over a restart, and is not sent again.
    _test.restart()
    resumeTransfers()
    expect(await engine.exportTemplate({ ref: "dsk-a-1", targets: both })).toEqual({ format, manifest })
    expect((await engine.templateExportStatus({ ref: "dsk-a-1" })).state).toBe("done")
    expect(sends()).toHaveLength(2)
    // Beside a list that is asked often: no parts.
    expect(((await engine.list()) as any).templates[0].export).toEqual({ state: "done" })
  })

  it("goes one at a time, whoever asks; the same one asked twice at once is sent once", async () => {
    let open = () => {}
    const gate = new Promise<void>((r) => (open = r))
    odd = async () => void (await gate)
    template("dsk-a-1", { root: randomBytes(1000) }, { volumeDisks: [] })
    template("dsk-b-1", { root: randomBytes(1000) }, { volumeDisks: [] })
    const to = (n: string) => ({ root: multipart(n) })
    await Promise.all([engine.exportTemplate({ ref: "dsk-a-1", targets: to("a") }), engine.exportTemplate({ ref: "dsk-a-1", targets: to("a") }), engine.exportTemplate({ ref: "dsk-b-1", targets: to("b") })])
    await vi.waitFor(() => expect(requests.length).toBe(1))
    expect(await engine.templateExportStatus({ ref: "dsk-a-1" })).toMatchObject({ state: "uploading", disks: { root: { state: "uploading" } } })
    expect(await engine.templateExportStatus({ ref: "dsk-b-1" })).toMatchObject({ state: "queued", disks: { root: { state: "queued" } } })
    open()
    await exported("dsk-b-1")
    expect(sends()).toEqual(["zfs send default/spunto/templates/dsk-a-1-root@ready", "zfs send default/spunto/templates/dsk-b-1-root@ready"])
  })

  it("refuses before the first byte what it cannot send whole", async () => {
    template("dsk-a-1")
    template("usr-a-1", undefined, { kind: "user" })
    template("dsk-p-1", undefined, { state: "pending" })
    const no = (targets: unknown, message: RegExp, ref = "dsk-a-1") => refused(engine.exportTemplate({ ref, targets: targets as never }), { code: "invalid", message: expect.stringMatching(message) })
    await refused(engine.exportTemplate({ ref: "dsk-none", targets: both }), { code: "not_found" })
    await no(both, /holds a memory/, "usr-a-1")
    await no(both, /not ready/, "dsk-p-1")
    await no(undefined, /one per disk/)
    await no({ root: both.root }, /none for the disk workspace/)
    await no({ ...both, data: both.root }, /no disk "data"/)
    for (const bad of [`ftp://x/?${SECRET}`, `file:///etc/shadow?${SECRET}`, `http://me:s3cr3t@x/`, `s3cr3t`, 7, undefined]) {
      await no({ ...both, workspace: { ...both.workspace, parts: [url("ok"), bad] } }, /^targets\.workspace\.parts\[1\]: /)
      await no({ ...both, workspace: { kind: "resumable", url: bad } }, /^targets\.workspace\.url: /)
    }
    await no({ ...both, workspace: { ...both.workspace, partSize: 0 } }, /partSize/)
    await no({ ...both, workspace: { ...both.workspace, partSize: GIB } }, /partSize/)
    await no({ ...both, workspace: { ...both.workspace, parts: [] } }, /parts is a list/)
    await no({ ...both, workspace: { kind: "ftp" } }, /kind/)
    expect(requests).toEqual([])
    expect(sends()).toEqual([])
    expect(await engine.templateExportStatus({ ref: "dsk-a-1" })).toMatchObject({ state: "none" })
  })

  it("is never done when one disk failed, says why without the bucket's words, and starts over with new addresses", async () => {
    template("dsk-a-1")
    odd = (req, res) => req.url!.includes("workspace") && (req.resume(), res.writeHead(403).end(`<Error><Code>AccessDenied</Code><Message>Request has expired</Message><Url>${url("workspace.1")}</Url></Error>`), true)
    await engine.exportTemplate({ ref: "dsk-a-1", targets: both })
    const st = await exported("dsk-a-1", "failed")
    expect(st).toMatchObject({ error: expect.stringMatching(/^disk workspace: part 1: the bucket refused the upload: HTTP 403 \(AccessDenied\), the signed address has expired or does not allow it; 0\.\d of 0\.1 MB given to the kernel in \d\.\d s$/), disks: { root: { state: "done" }, workspace: { state: "failed" } } })
    odd = null
    const again = { root: multipart("root-2"), workspace: multipart("workspace-2") }
    await engine.exportTemplate({ ref: "dsk-a-1", targets: again })
    expect((await exported("dsk-a-1")).error).toBeUndefined()
    expect(assemble("root-2").length).toBeGreaterThan(0)
  })

  it("sends a part again when the bucket says it heard nothing, and the journal says of which disk", async () => {
    template("dsk-a-1")
    const from = printed.length
    let once = true
    odd = (req, res) => once && req.url!.includes("workspace") && ((once = false), req.resume(), res.writeHead(400).end(`<Error><Code>RequestTimeout</Code><Message>${SECRET}</Message></Error>`), true)
    await engine.exportTemplate({ ref: "dsk-a-1", targets: both })
    const st = await exported("dsk-a-1")
    expect(st.error).toBeUndefined()
    expect(zlib.zstdDecompressSync(assemble("workspace")).equals(streamOf(pool.get(`${T}dsk-a-1-ws`)!))).toBe(true)
    expect(printed.slice(from).filter((l) => l.includes("again"))).toEqual([
      expect.stringMatching(/^'?\[firecracker\] export of dsk-a-1: disk workspace, part 1: the bucket refused the upload: HTTP 400 \(RequestTimeout\); .* MB given to the kernel in .* s; 127\.0\.0\.1 \(IPv4\), (new|reused) connection; sent again in 1 s'?$/),
    ])
  })

  it("follows no redirection, and gives up on a bucket that is gone", async () => {
    template("dsk-a-1")
    odd = (req, res) => (req.resume(), res.writeHead(307, { location: url("elsewhere") }).end(), true)
    await engine.exportTemplate({ ref: "dsk-a-1", targets: both })
    expect((await exported("dsk-a-1", "failed")).error).toMatch(/HTTP 307, a redirection, which is not followed/)
    await engine.exportTemplate({ ref: "dsk-a-1", targets: { ...both, root: { kind: "resumable", url: url("session") } } })
    expect((await exported("dsk-a-1", "failed")).error).toMatch(/HTTP 307/)
    expect(requests.some((r) => r.includes("elsewhere"))).toBe(false)
  })

  it("is failed when zfs send ends badly, all its bytes sent: a resumable object is not even finished", async () => {
    template("dsk-a-1")
    host.sendExit.set(`${T}dsk-a-1-root`, 1)
    for (const root of [both.root, { kind: "resumable", url: url("session") }]) {
      await engine.exportTemplate({ ref: "dsk-a-1", targets: { ...both, root } as never })
      expect(await exported("dsk-a-1", "failed")).toMatchObject({ error: "disk root: zfs send exited with 1: I/O error", disks: { root: { state: "failed" }, workspace: { state: "failed" } } })
    }
    expect(objects.has("/session")).toBe(false)
  })

  it("is failed when the addresses are too few for it", async () => {
    template("dsk-a-1")
    await engine.exportTemplate({ ref: "dsk-a-1", targets: { ...both, root: multipart("root", 2) } })
    expect((await exported("dsk-a-1", "failed")).error).toMatch(/larger than one upload allows \(2 parts/)
  })

  it("under way or waiting when the daemon stops, is failed for the next one", async () => {
    template("dsk-a-1")
    template("dsk-b-1")
    odd = () => new Promise(() => {})
    await engine.exportTemplate({ ref: "dsk-a-1", targets: both })
    await engine.exportTemplate({ ref: "dsk-b-1", targets: both })
    await vi.waitFor(() => expect(requests.length).toBe(1))
    const file = readFileSync(registryFile(), "utf8")
    expect(JSON.parse(file).templates["dsk-a-1"].export.state).toBe("uploading")
    resetRegistry()
    resetTransfers()
    for (const ref of ["dsk-a-1", "dsk-b-1"]) expect(await engine.templateExportStatus({ ref })).toMatchObject({ state: "failed", error: expect.stringContaining("restart"), disks: { root: { state: "failed" } } })
    odd = null
    await killed()
    await engine.exportTemplate({ ref: "dsk-b-1", targets: both })
    await exported("dsk-b-1")
  })
})

describe("import", () => {
  it("makes a template of what was sent, its disks the same", async () => {
    const volumes = [{ name: "data", sizeGb: 2, mount: "/data", persist: "keep" }, { name: "cache", sizeGb: 1, mount: "/cache", persist: "box" }]
    const { manifest, sources } = await sent("dsk-a-1", { root: randomBytes(200_000), "vol-data": randomBytes(90_000) }, { volumes, volumeDisks: ["data"], resources: { cpus: 1.5 } }, { root: both.root, data: multipart("data") })
    expect(manifest).toMatchObject({ volumes, volumeDisks: ["data"], resources: { cpus: 1.5 } })
    const given = JSON.parse(JSON.stringify(manifest))
    expect(await engine.importTemplate({ ref: "imp-x1", manifest: given, sources })).toMatchObject({ ref: "imp-x1" })
    expect(await settled("imp-x1")).toMatchObject({ state: "ready", disks: [{ name: "root" }, { name: "data" }] })
    for (const part of ["root", "vol-data"]) expect(pool.get(`${T}imp-x1-${part}`)).toEqual(pool.get(`${T}dsk-a-1-${part}`))
    expect(left("nothing")).toEqual([])
    expect(reg().templates["imp-x1"]).toMatchObject({ kind: "disks", size: "small", volumes, volumeDisks: ["data"], resources: { cpus: 1.5 }, mem: "", vmstate: "" })
    // Never the stream's own name, nothing forced.
    expect(receives()).toEqual(["root", "vol-data"].map((p) => `zfs receive -u ${IN}/imp-x1-${p}@ready`))
    // Asked again: the same, read once.
    await engine.importTemplate({ ref: "imp-x1", manifest: given, sources })
    expect(receives()).toHaveLength(2)
    await refused(engine.importTemplate({ ref: "imp-x1", manifest: { ...given, size: "large" }, sources }), { code: "invalid", message: expect.stringContaining("another copy") })
    // And it can be sent again from here.
    await engine.exportTemplate({ ref: "imp-x1", targets: { root: both.root, data: multipart("data") } })
    await exported("imp-x1")
    // What looks at what a machine holds leaves it.
    await pruneDisks()
    await sweepImports()
    expect((await engine.templateStatus({ ref: "imp-x1" })).state).toBe("ready")
    expect(pool.has(`${T}imp-x1-root`)).toBe(true)
  })

  it("takes nothing but what was sent: no template, and nothing left", async () => {
    const { manifest, sources } = await sent()
    const good = objects.get("/workspace")!
    const others = new Map(pool)
    const fails = async (why: RegExp, from: object = sources) => {
      await engine.importTemplate({ ref: "imp-x1", manifest, sources: from as never })
      const st = await settled("imp-x1")
      expect(st).toMatchObject({ state: "error", detail: expect.stringMatching(why) })
      await vi.waitFor(() => expect(left("imp-x1")).toEqual([]))
      for (const [name, d] of others) expect(pool.get(name)).toBe(d)
      await refused(engine.create({ sandboxId: "x", name: "x", image: "i", bootstrap: "true", env: {}, from: "imp-x1" }), { code: "not_found", message: expect.stringContaining("imp-x1 failed") })
    }
    objects.set("/workspace", good.subarray(0, -10))
    await fails(/bytes, not the \d+ announced/)
    // No length said: counted.
    odd = (req, res) => req.url!.includes("workspace") && (res.writeHead(200), res.write(good.subarray(0, 1000)), res.end(), true)
    await fails(/cut short: 1000 bytes of/)
    odd = (req, res) => req.url!.includes("workspace") && (res.writeHead(200), res.write(good), res.end("more"), true)
    await fails(/larger than the \d+ bytes announced/)
    odd = (req, res) => req.url!.includes("workspace") && (res.writeHead(200, { "content-length": good.length }), res.write(good.subarray(0, 1000), () => res.destroy()), true)
    await fails(/rest of the download|ECONNRESET/)
    odd = null
    // One bit, in the data: zstd sees nothing of it, as its frames have no checksum.
    const bit = Buffer.from(good)
    bit[bit.length - 50]! ^= 1
    objects.set("/workspace", bit)
    await fails(/its sha256 differs/)
    objects.set("/workspace", good)
    await fails(/its sha256 differs/, { ...sources, workspace: { ...sources.workspace, sha256: "0".repeat(64) } })
    const garbage = randomBytes(500)
    objects.set("/workspace", garbage)
    await fails(/not what an export wrote/, { ...sources, workspace: { ...sources.workspace, bytes: 500, sha256: createHash("sha256").update(garbage).digest("hex") } })
    await fails(/of 5 bytes, not the 1073741824 of the manifest/, instead(sources, "workspace", Buffer.concat([begin(), Buffer.from("5\nabc")])))
    // And, once it is right, the same ref.
    objects.set("/workspace", good)
    await engine.importTemplate({ ref: "imp-x1", manifest, sources })
    expect((await settled("imp-x1")).state).toBe("ready")
  })

  it("gives zfs nothing of a stream that is not one disk's full one", async () => {
    const { manifest, sources } = await sent()
    const streams: [string, Buffer][] = [
      ["several datasets", begin({ hdr: 2, type: 0, payload: 564 })], // zfs send -R, -p
      ["several datasets", begin({ payload: 500 })],
      ["not a disk's", begin({ type: 2 })],
      ["incremental", begin({ from: 1442421881050352536n })],
      ["incremental", begin({ flags: 13 })],
      ["partial or encrypted", begin({ features: 1n << 24n })],
      ["partial or encrypted", begin({ features: 1n << 20n })],
      ["not a ZFS stream", Buffer.alloc(400)],
      ["not a ZFS stream", begin().subarray(0, 100)],
    ]
    for (const [why, head] of streams) {
      const seen: number[] = []
      host.before = (line) => line.startsWith("zfs list") && seen.push(left("imp-x1").length)
      await engine.importTemplate({ ref: "imp-x1", manifest, sources: instead(sources, "root", Buffer.concat([head, Buffer.from("1073741824\n"), randomBytes(1000)].slice(0, head.length < 312 ? 1 : 3))) as never })
      expect(await settled("imp-x1")).toMatchObject({ state: "error", detail: expect.stringContaining(why) })
      // Not even begun: the fake pool has a dataset from the first byte it is given.
      expect(Math.max(...seen)).toBe(0)
    }
    expect(notOneDisk(begin())).toBeUndefined()
    expect(notOneDisk(begin({ features: 0x420000n }))).toBeUndefined() // zfs send -c
  })

  it("has no disk in a template's name before all of them are checked", async () => {
    const { manifest, sources } = await sent()
    let seen: string[] = []
    odd = (req) => req.url!.includes("workspace") && void (seen = [...pool.keys()].filter((k) => k.includes("imp-x1")))
    await engine.importTemplate({ ref: "imp-x1", manifest, sources: { ...sources, workspace: { ...sources.workspace, sha256: "0".repeat(64) } } as never })
    await settled("imp-x1")
    expect(seen).toEqual([`${IN}/imp-x1-root`])
    expect(host.commands.some((c) => c.startsWith("zfs rename"))).toBe(false)
  })

  it("says a refusal by its status and S3's code, and follows no redirection", async () => {
    const { manifest, sources } = await sent()
    const answers = async (status: number, headers: object, body: string) => {
      odd = (_req, res) => (res.writeHead(status, headers as never).end(body), true)
      await engine.importTemplate({ ref: "imp-x1", manifest, sources: sources as never })
      return (await settled("imp-x1")).detail
    }
    expect(await answers(403, {}, `<Error><Code>AccessDenied</Code><Message>${SECRET}</Message></Error>`)).toBe("the bucket refused the download: HTTP 403 (AccessDenied), the signed address has expired or does not allow it")
    expect(await answers(500, {}, "the metadata of 169.254.169.254: s3cr3t")).toBe("the bucket refused the download: HTTP 500")
    requests = []
    expect(await answers(302, { location: url("elsewhere") }, "")).toBe("the bucket refused the download: HTTP 302, a redirection, which is not followed")
    expect(requests).toEqual(["GET /root"])
  })

  it("checks all it is given", async () => {
    const { manifest, sources } = await sent()
    const no = (more: object, message: RegExp) => refused(engine.importTemplate({ ref: "imp-x1", manifest, sources, ...more } as never), { code: "invalid", message: expect.stringMatching(message) })
    for (const ref of [undefined, "", "x1", "dsk-a-1", "imp-", "imp-A", "imp-a--b", "imp-a-", "imp-a/b", "imp-a@b", "imp-../x", "imp-a b", "imp-a\n", `imp-${"a".repeat(61)}`, "imp-a-vol", "imp-a-vol-b"]) await no({ ref }, /^ref: /)
    for (const ref of ["imp-a", "imp-0f8fad5b-d9cb-469f-a165-70867728950e", "imp-volume", `imp-${"a".repeat(60)}`]) expect(checkImportRef(ref)).toBe(ref)
    const m = (more: object) => ({ manifest: { ...manifest, ...more } })
    await no({ manifest: undefined }, /manifest/)
    await no(m({ format: "docker-image" }), /format/)
    await no(m({ version: 2, other: 1 }), /version 2 is not known/)
    await no(m({ env: { A: "b" } }), /unknown field "env"/)
    await no(m({ size: "huge" }), /no size "huge"/)
    await no(m({ resources: { cpus: 1000 } }), /out of bounds/)
    await no(m({ volumes: [{ name: "../x", sizeGb: 1, mount: "/x", persist: "box" }] }), /volume name/)
    await no(m({ volumes: [{ name: "workspace", mount: "/workspace" }] }), /volume workspace/)
    await no(m({ volumeDisks: ["data"] }), /volumeDisks/)
    await no(m({ volumeDisks: ["workspace", "workspace"] }), /volumeDisks/)
    await no(m({ volumeDisks: [] }), /disks is the list/)
    await no(m({ disks: [manifest.disks[0], manifest.disks[0]] }), /nothing of the disk workspace/)
    await no(m({ disks: manifest.disks.map((d) => ({ ...d, sizeBytes: 1e15 })) }), /on this machine/)
    await no(m({ disks: manifest.disks.map((d) => ({ ...d, usedBytes: -1 })) }), /usedBytes/)
    const s = (more: object) => ({ sources: { ...sources, root: { ...sources.root, ...more } } })
    await no({ sources: { root: sources.root } }, /none for the disk workspace/)
    await no({ sources: { ...sources, __proto__: null, data: sources.root } }, /no disk "data"/)
    for (const u of [`ftp://x/?${SECRET}`, "file:///etc/shadow", "http://u:s3cr3t@x/", "", 5]) await no(s({ url: u }), /^sources\.root\.url: /)
    for (const headers of [{ "x-key": "s3cr3t\nx" }, { "bad name": HEADER }, { a: 5 }, [HEADER], HEADER]) await no(s({ headers }), /^sources\.root: headers/)
    await no(s({ bytes: 0 }), /bytes/)
    await no(s({ sha256: "abc" }), /sha256/)
    expect(receives()).toEqual([])
    expect(reg().templates["imp-x1"]).toBeUndefined()
    // A name of its own, one that is not an import's is never taken over.
    reg().templates["imp-x1"] = { ...reg().templates["dsk-a-1"]!, ref: "imp-x1" }
    await no({}, /another template/)
  })

  it("is refused at once when its disks would not fit, and stopped when the room goes", async () => {
    const { manifest, sources } = await sent()
    const big = { ...manifest, disks: manifest.disks.map((d) => ({ ...d, usedBytes: 20 * GIB })) }
    requests = []
    host.free = 44 * GIB
    await refused(engine.importTemplate({ ref: "imp-x1", manifest: big, sources: sources as never }), { code: "capacity", message: expect.stringContaining("40.0 GB of disks") })
    expect(requests).toEqual([])
    expect(reg().templates["imp-x1"]).toBeUndefined()
    // Room for one, not for another beside it.
    host.free = 70 * GIB
    odd = () => new Promise(() => {})
    await engine.importTemplate({ ref: "imp-x1", manifest: big, sources: sources as never })
    await refused(engine.importTemplate({ ref: "imp-x2", manifest: big, sources: sources as never }), { code: "capacity" })
    // Under what a new box leaves (5 GiB): stopped, whatever the manifest said.
    await vi.waitFor(() => expect(receives().length).toBe(1))
    host.free = 4 * GIB
    expect(await settled("imp-x1")).toMatchObject({ state: "error", detail: expect.stringContaining("nearly full") })
    await vi.waitFor(() => expect(left("imp-x1")).toEqual([]))
    bucket.closeAllConnections()
  })

  it("is the same one under other signed addresses: read once, and started over with the new ones after an error", async () => {
    const { manifest, sources } = await sent()
    // Signed again, and a manifest that a database gave back in another order.
    const signed = (n: number) => Object.fromEntries(Object.entries(sources).reverse().map(([k, v]) => [k, { sha256: v.sha256, bytes: v.bytes, url: `${base}/${k}?n=${n}&${SECRET}` }]))
    const shuffled = Object.fromEntries(Object.entries(manifest).reverse()) as unknown as typeof manifest
    const ask = (n: number) => engine.importTemplate({ ref: "imp-x1", manifest: shuffled, sources: signed(n) })
    const seen: string[] = []
    let open = () => {}
    const gate = new Promise<void>((r) => (open = r))
    odd = async (req) => (seen.push(req.url!.split("&")[0]!), void (await gate))
    await engine.importTemplate({ ref: "imp-x0", manifest, sources })
    for (const n of [1, 2]) expect(await ask(n)).toMatchObject({ ref: "imp-x1" })
    expect((await engine.templateStatus({ ref: "imp-x1" })).detail).toBe("waiting for its turn")
    open()
    await vi.waitFor(() => expect(seen).toContain("/root?n=1"))
    await ask(3)
    expect((await settled("imp-x1")).state).toBe("ready")
    await ask(4)
    expect(seen.filter((u) => u.includes("n="))).toEqual(["/root?n=1", "/workspace?n=1"])

    await engine.deleteTemplate({ ref: "imp-x1" })
    seen.length = 0
    odd = (req, res) => (seen.push(req.url!.split("&")[0]!), req.url!.includes("n=5") && (res.writeHead(403).end(), true))
    await ask(5)
    expect((await settled("imp-x1")).state).toBe("error")
    await ask(6)
    expect((await settled("imp-x1")).state).toBe("ready")
    expect(seen).toEqual(["/root?n=5", "/root?n=6", "/workspace?n=6"])
  })

  it("never lets a box start on the plain image in its place", async () => {
    const make = (id: string) => engine.create({ sandboxId: id, name: id, image: "i", bootstrap: "true", env: {}, from: "imp-x1" })
    await refused(make("x"), { code: "not_found", message: "no import imp-x1 on this machine" })
    expect(reg().vms).toEqual({})
    const { manifest, sources } = await sent()
    let open = () => {}
    const gate = new Promise<void>((r) => (open = r))
    odd = async () => void (await gate)
    await engine.importTemplate({ ref: "imp-x1", manifest, sources })
    await refused(make("x"), { code: "not_found", message: "the import imp-x1 is not ready" })
    open()
    await settled("imp-x1")
    // Gone once the create has answered (a delete waits for it: another registry, a hand).
    let turn = () => {}
    void serial("sbx-x", () => new Promise<void>((r) => (turn = r)))
    await make("x")
    delete reg().templates["imp-x1"]
    turn()
    await vi.waitFor(() => expect(reg().vms["sbx-x"]).toMatchObject({ state: "error", error: expect.stringContaining("no import imp-x1 on this machine") }))
    expect(host.commands.some((c) => c.includes("images/"))).toBe(false)
    await engine.deleteTemplate({ ref: "imp-x1" })
    await refused(make("y"), { code: "not_found" })
  })

  it("goes one at a time", async () => {
    const { manifest, sources } = await sent()
    let open = () => {}
    const gate = new Promise<void>((r) => (open = r))
    odd = async () => void (await gate)
    for (const ref of ["imp-x1", "imp-x2"]) await engine.importTemplate({ ref, manifest, sources: sources as never })
    await vi.waitFor(() => expect(receives()).toHaveLength(1))
    expect(await engine.templateStatus({ ref: "imp-x2" })).toEqual({ state: "pending", detail: "waiting for its turn" })
    open()
    expect((await settled("imp-x2")).state).toBe("ready")
  })

  it("cut by a restart, wherever it was, is an error with nothing left", async () => {
    const { manifest, sources } = await sent()
    // The daemon stops before each of these, and the next one starts.
    for (const at of [/^zfs rename \S+-root /, /^zfs rename \S+-ws /, /^zfs list -Hp .*imports\/imp-x\d+-ws$/, /^zfs create/]) {
      const ref = `imp-x${Math.random().toString().slice(2, 8)}`
      if (at.source.includes("create")) pool.delete(IN)
      const stopped = new Promise<void>((r) => (host.before = (line) => (at.test(line) ? (r(), new Promise(() => {})) : undefined)))
      await engine.importTemplate({ ref, manifest, sources: sources as never })
      await stopped
      expect(JSON.parse(readFileSync(registryFile(), "utf8")).templates[ref].state).toBe("pending")
      host.before = null
      pool.set(`${IN}/somebody-root`, disk(Buffer.alloc(0)))
      pool.set(IN, disk(Buffer.alloc(0)))
      _test.restart()
      resumeTransfers()
      expect(await engine.templateStatus({ ref })).toMatchObject({ state: "error", detail: expect.stringContaining("restart") })
      await sweepImports()
      expect(left(ref)).toEqual([])
      expect(pool.has(`${T}dsk-a-1-root`)).toBe(true)
      await engine.importTemplate({ ref, manifest, sources: sources as never })
      expect((await settled(ref)).state).toBe("ready")
    }
  })

  it("keeps trying to take away what a failed one left", async () => {
    const { manifest, sources } = await sent()
    objects.set("/workspace", Buffer.alloc(sources.workspace!.bytes))
    host.before = (line) => {
      if (line.startsWith("zfs destroy") && line.includes("imp-x1")) throw new Error("never answered")
    }
    const unheard = process.listeners("unhandledRejection")
    process.removeAllListeners("unhandledRejection").on("unhandledRejection", () => {})
    await engine.importTemplate({ ref: "imp-x1", manifest, sources: sources as never })
    await vi.waitFor(() => expect(reg().templates["imp-x1"]).toMatchObject({ state: "error", import: { left: true } }))
    process.removeAllListeners("unhandledRejection")
    for (const l of unheard) process.on("unhandledRejection", l as never)
    expect(left("imp-x1")).toEqual([`${IN}/imp-x1-root`])
    host.before = null
    resetTransfers()
    await sweepImports()
    expect(left("imp-x1")).toEqual([])
    expect(reg().templates["imp-x1"]!.import!.left).toBeUndefined()
  })
})

describe("delete", () => {
  it("stops an export, and an import, before it takes the disks", async () => {
    const { manifest, sources } = await sent()
    odd = (req, res) => new Promise((r) => (res.on("close", () => r(true)), req.resume()))
    template("dsk-b-1")
    await engine.exportTemplate({ ref: "dsk-b-1", targets: both })
    await vi.waitFor(() => expect(host.running.size).toBe(1))
    host.before = (line) => void (/^zfs destroy .*(dsk-b-1|imp-x1)/.test(line) && expect(host.running.size).toBe(0))
    await Promise.all([engine.deleteTemplate({ ref: "dsk-b-1" }), engine.deleteTemplate({ ref: "dsk-b-1" })])
    expect(left("dsk-b-1")).toEqual([])
    expect(await engine.templateExportStatus({ ref: "dsk-b-1" })).toEqual({ state: "none", disks: {} })

    await engine.importTemplate({ ref: "imp-x1", manifest, sources: sources as never })
    await engine.importTemplate({ ref: "imp-x2", manifest, sources: sources as never })
    await vi.waitFor(() => expect(host.running.size).toBe(1))
    // One that waits for its turn does not wait to go.
    await engine.deleteTemplate({ ref: "imp-x2" })
    expect(host.running.size).toBe(1)
    await refused(Promise.all([engine.deleteTemplate({ ref: "imp-x1" }), engine.importTemplate({ ref: "imp-x1", manifest, sources: sources as never })]), { code: "invalid", message: expect.stringContaining("being deleted") })
    await vi.waitFor(() => expect(reg().templates["imp-x1"]).toBeUndefined())
    expect(left("imp-x")).toEqual([])
    expect(receives()).toHaveLength(1)
    // Its turn is free, its name too.
    odd = null
    await engine.importTemplate({ ref: "imp-x1", manifest, sources: sources as never })
    expect((await settled("imp-x1")).state).toBe("ready")
  })

  it("as a box is made from it: the box has its disks, and nothing of the template stays", async () => {
    const { manifest, sources } = await sent()
    await engine.importTemplate({ ref: "imp-x1", manifest, sources: sources as never })
    await settled("imp-x1")
    let open = () => {}
    const gate = new Promise<void>((r) => (open = r))
    host.before = (line) => (line.startsWith("zfs clone") && line.includes("-ws@ready") ? gate : undefined)
    await engine.create({ sandboxId: "x", name: "x", image: "i", bootstrap: "true", env: {}, from: "imp-x1" })
    const gone = engine.deleteTemplate({ ref: "imp-x1" })
    await refused(engine.create({ sandboxId: "y", name: "y", image: "i", bootstrap: "true", env: {}, from: "imp-x1" }), { code: "invalid", message: expect.stringContaining("being deleted") })
    await vi.waitFor(() => expect(pool.has("default/spunto/vms/sbx-x-root")).toBe(true))
    expect(pool.has(`${T}imp-x1-root`)).toBe(true)
    open()
    await gone
    await vi.waitFor(() => expect(reg().vms["sbx-x"]!.state).toBe("running"))
    expect(left("imp-x1")).toEqual([])
    for (const d of ["vms/sbx-x-root", "ws/x"]) expect(pool.get(`default/spunto/${d}`)).toMatchObject({ snaps: new Set(), origin: undefined })
  })
})

it("leaves nothing of a copy once it and the boxes made from it are gone, in whatever order", async () => {
  for (const order of [["x", "y"], ["y", "x"]]) {
    for (const d of ["vms/sbx-a-root", "ws/a"]) pool.set(`default/spunto/${d}`, disk(Buffer.from("a")))
    pool.get("default/spunto/vms/sbx-a-root")!.snaps = new Set(["dsk-a-1"])
    pool.get("default/spunto/ws/a")!.snaps = new Set(["dsk-a-1"])
    template("dsk-a-1")
    pool.get(`${T}dsk-a-1-root`)!.origin = "default/spunto/vms/sbx-a-root@dsk-a-1"
    pool.get(`${T}dsk-a-1-ws`)!.origin = "default/spunto/ws/a@dsk-a-1"
    for (const id of order) await engine.create({ sandboxId: id, name: id, image: "i", bootstrap: "true", env: {}, from: "dsk-a-1" })
    await engine.deleteTemplate({ ref: "dsk-a-1" })
    await vi.waitFor(() => expect(Object.values(reg().vms).map((v) => v.state)).toEqual(["running", "running"]))
    for (const id of order) {
      await engine.destroy({ handle: `sbx-${id}` })
      await vi.waitFor(() => expect(reg().vms[`sbx-${id}`]).toBeUndefined())
      if (id === order[0]) expect(pool.get(`default/spunto/vms/sbx-${order[1]}-root`)).toBeTruthy()
    }
    expect([...pool].flatMap(([n, d]) => [n, ...[...d.snaps].map((s) => `${n}@${s}`)])).toEqual(["default/spunto", "default/spunto/vms/sbx-a-root", "default/spunto/ws/a"])
  }
})

it("says what an object can be at most: over what real streams came to, and what zstd makes of random bytes", async () => {
  // ZFS 2.4, 16K blocks: [announced, logicalreferenced, real]. Random bytes; one block in two.
  for (const [announced, logical, real] of [[637955560, 630870016, 641139403], [199433736, 197132288, 204099008]] as const) {
    expect(announced).toBeLessThan(real)
    expect(maxObjectBytes(announced, logical, 16384)).toBeGreaterThan(real * (1 + 1 / 256))
  }
  // What a disk of random bytes really comes to, compressed: the worst there is.
  const data = randomBytes(8 * 1024 ** 2)
  template("dsk-a-1", { root: data }, { volumeDisks: [] })
  await engine.exportTemplate({ ref: "dsk-a-1", targets: { root: multipart("root", 20, 1024 ** 2) } })
  const { bytes } = (await exported("dsk-a-1")).disks.root!
  expect(bytes).toBeGreaterThan(data.length)
  expect(bytes).toBeLessThan((await engine.templateStatus({ ref: "dsk-a-1" })).disks![0]!.maxBytes)
})

it("holds a transfer to its rate, of the disk's own bytes", async () => {
  const took = async (rate: number) => {
    const t0 = performance.now()
    await pipeline(Readable.from((function* () { for (let i = 0; i < 64; i++) yield Buffer.alloc(65_536) })()), new Pacer(rate), new Writable({ write: (_c, _e, cb) => cb() }))
    return performance.now() - t0
  }
  // 4.2 MB, half a second's worth of which may be made up for.
  expect(await took(4)).toBeGreaterThan(450)
  expect(await took(0)).toBeLessThan(300)
})

it("never shows an error's own words", () => {
  const err = Object.assign(new TypeError(`Invalid URL ${SECRET}`), { code: "ERR_INVALID_URL", input: SECRET })
  expect(said(err)).toBe("the transfer failed (ERR_INVALID_URL)")
  expect(said(new Error(SECRET))).toBe("the transfer failed (unknown error)")
  expect(said(SECRET)).toBe("the transfer failed (unknown error)")
})
