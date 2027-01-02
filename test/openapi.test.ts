/**
 * openapi.yaml against the daemon: every route of src/daemon/http.ts is in it and the reverse, and what the daemon
 * answers, over HTTP, is what it says — nothing more, nothing less. The daemon and the engine are the real ones on a
 * fake host: what needs a machine (a boot, a RAM written, an unpacked image) is done at once, and the guest agent is a few
 * lines speaking its protocol. So the shapes are checked, not that a box does what was asked.
 */
import { EventEmitter } from "node:events"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import type { AddressInfo } from "node:net"
import { dirname, join } from "node:path"
import { PassThrough } from "node:stream"
import http from "node:http"
import { Validator } from "@seriousme/openapi-schema-validator"
import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { parse } from "yaml"
import { frame, FrameReader, json, T } from "../src/protocol"

const host = vi.hoisted(() => {
  const { mkdtempSync } = require("node:fs") as typeof import("node:fs")
  const { tmpdir } = require("node:os") as typeof import("node:os")
  const root = mkdtempSync(`${tmpdir()}/sbx-openapi-`)
  for (const k of ["OPT", "STATE", "RUN", "KVM", "KERNEL", "ZVOL_DIR", "MEMINFO", "CGROUP_ROOT", "SYSFS_NET", "KSTAT"]) process.env[`SPUNTO_FC_${k}`] = `${root}/${k.toLowerCase()}`
  process.env.SBX_STATE_DIR = `${root}/daemon`
  process.env.SBX_API_TOKEN = "t0ken"
  return { root, /** The pool's free space, GiB. */ poolGb: 100, /** Units whose VMM died. */ dead: new Set<string>() }
})

vi.mock("node:child_process", async (original) => {
  const execFile = (cmd: string, args: string[], _opts: unknown, cb: (err: Error | null, out: string, errOut: string) => void) => {
    const line = `${cmd} ${args.join(" ")}`
    let out = ""
    let err: Error | null = null
    if (cmd === "journalctl") out = "[spunto-init] bootstrap started\n"
    else if (line.startsWith("systemctl is-active")) err = host.dead.has(args.at(-1)!) ? new Error("inactive") : null
    else if (line.startsWith("systemctl show vms.slice")) out = `MemoryMax=${64 * 1024 ** 3}\nMemoryCurrent=${8 * 1024 ** 3}\nControlGroup=/vms.slice\n`
    else if (line.startsWith("systemctl show")) out = args.filter((a) => a.endsWith(".service")).map((u) => `Id=${u}\nControlGroup=/vms.slice/box\n`).join("\n")
    else if (line.startsWith("zfs list") && line.includes("/ws/")) err = new Error("dataset does not exist")
    else if (line.startsWith("zfs list") && line.includes("/imports")) err = new Error("dataset does not exist")
    else if (args.includes("volsize,referenced,logicalreferenced")) out = `${20 * 1024 ** 3}\n4096\n8192\n`
    else if (line.startsWith("zfs send -nP")) out = "full\tx@ready\t9000\nsize\t9000\n"
    else if (line.startsWith("zfs get") && args.includes("available")) out = `${host.poolGb * 1024 ** 3}\n`
    else if (line.startsWith("zfs get")) out = `${10 * 1024 ** 3}\n`
    setImmediate(() => cb(err, out, err?.message ?? ""))
    return { stdin: { on() {}, end() {} } }
  }
  // `nsenter … nc`: the way to a box's agent, here an agent of a few lines.
  const spawn = (cmd: string) => {
    // A disk sent to a bucket; a received one is refused, as any stream of this fake host would be.
    if (cmd === "zfs") {
      const zfs = Object.assign(new EventEmitter(), { stdin: new PassThrough().resume(), stdout: new PassThrough(), stderr: new PassThrough(), kill: () => zfs.emit("close", 1) })
      zfs.stdout.on("end", () => zfs.emit("close", 0))
      zfs.stdout.end("a disk")
      return zfs
    }
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: () => child.emit("close", null) })
    const reader = new FrameReader()
    let op: any
    const exit = (o: object) => child.stdout.write(frame(T.exit, { code: 0, ...o }))
    const ran = () => {
      if (op.detach) return exit({ pid: 412, log: "/var/log/sbx/412.log" })
      child.stdout.write(frame(T.stdout, Buffer.from("out")))
      child.stdout.write(frame(T.stderr, Buffer.from("err")))
      exit(op.cmd.includes("killed") ? { code: 137, signal: "killed" } : {})
    }
    let bytes = 0
    child.stdin.on("data", (c: Buffer) => {
      for (const f of reader.push(c)) {
        if (f.type === T.hello) {
          op = json(f.payload)
          if (op.op === "info") exit({ version: "x" })
          else if (op.op === "read" && op.path !== "/etc/hostname") child.stdout.write(frame(T.error, { message: `read: open ${op.path}: no such file or directory` }))
          else if (op.op === "exec" && op.cmd[0] === "nope") child.stdout.write(frame(T.error, { message: "exec: nope: not found" }))
          else child.stdout.write(frame(T.ready, op.op === "read" ? { size: 5, mode: "644" } : {}))
          if (op.op === "read" && op.path === "/etc/hostname") (child.stdout.write(frame(T.stdout, Buffer.from("hello"))), exit({ bytes: 5 }))
        } else if (f.type === T.data) bytes += f.payload.length
        else if (f.type === T.close) op.op === "write" ? exit({ bytes }) : ran()
      }
    })
    return child
  }
  return { ...(await original<typeof import("node:child_process")>()), execFile, spawn }
})
vi.mock("../src/engine/host", async (original) => ({ ...(await original<typeof import("../src/engine/host")>()), ensureHost: async () => {} }))
vi.mock("../src/engine/vmm", async (original) => ({ ...(await original<typeof import("../src/engine/vmm")>()), stopVmm: async () => {}, loadSnapshot: async () => {}, coldBoot: async () => {}, refreshDrives: async () => {} }))
vi.mock("../src/engine/lifecycle", async (original) => {
  const { reg, save } = await import("../src/engine/registry")
  return {
    ...(await original<typeof import("../src/engine/lifecycle")>()),
    createInBackground: async (vm: any) => (await new Promise((r) => setTimeout(r, 30)), Object.assign(vm, { state: "running", starts: 1, timings: { createMs: 1 } }), save()),
    removeVm: async (vm: any) => (delete reg().vms[vm.handle], save()),
  }
})
const file = (name: string, text: string) => (mkdirSync(dirname(join(host.root, name)), { recursive: true }), writeFileSync(join(host.root, name), text), join(host.root, name))
vi.mock("../src/engine/snapshots", async (original) => {
  const { reg, save, vmOf } = await import("../src/engine/registry")
  let n = 0
  const template = (handle: string, kind: string) => {
    const tpl = { ref: `${kind}-${n++}`, handle, size: vmOf(handle).size, kind, state: "ready", vmstate: "", mem: file("ram", "x"), pauseMs: 3, createdAt: "t" }
    reg().templates[tpl.ref] = tpl as never
    return tpl
  }
  return {
    ...(await original<typeof import("../src/engine/snapshots")>()),
    freezeTemplate: async (handle: string, kind: string) => template(handle, kind),
    freezeDisks: async (handle: string) => template(handle, "disks"),
    finishStop: async (vm: any) => {
      await new Promise((r) => setTimeout(r, 30))
      const ram = { vmstate: file("vmstate", "x"), mem: file("ram", "x"), own: true, loadable: true, at: "t" }
      Object.assign(vm, { state: "stopped", snapshot: vm.stopKind === "pause" ? ram : undefined })
      save()
    },
  }
})
vi.mock("../src/engine/builds", async (original) => ({
  ...(await original<typeof import("../src/engine/builds")>()),
  startBuild: (b: any) => Object.assign(b, b.image === "broken" ? { state: "failed", phase: "failed", error: "the recipe exited with status 1 (see its log)" } : { state: "ready", phase: "ready", pre: "a log\n" }),
}))

const { ATTACH, routes, server } = await import("../src/daemon/http")
const { reg } = await import("../src/engine/registry")
const { Sandbox, SandboxClient } = await import("../src/client")

const text = readFileSync("openapi.yaml", "utf8")
const spec = parse(text)
const METHODS = ["get", "put", "post", "delete", "patch", "head", "options"]
const operations = Object.entries<any>(spec.paths).flatMap(([path, item]) => METHODS.filter((m) => item[m]).map((m) => ({ name: `${m.toUpperCase()} ${path}`, path, method: m.toUpperCase(), item, op: item[m] })))

/** A route's pattern as the paths of an OpenAPI file: `(start|resume)` is two of them. */
function pathsOf(pattern: RegExp): string[] {
  const path = pattern.source.replace(/^\^|\$$/g, "").replaceAll("\\/", "/").replaceAll("([^/]+)", "{id}")
  const either = /\(([\w|]+)\)/.exec(path)
  const all = either ? either[1]!.split("|").map((w) => path.replace(either[0], w)) : [path]
  for (const p of all) if (!/^[\w/{}-]+$/.test(p)) throw new Error(`a route this test cannot read: ${pattern}`)
  return all
}

describe("openapi.yaml", () => {
  it("is a valid OpenAPI 3.1 file", async () => {
    const res = await new Validator().validate(parse(text))
    expect(res.errors ?? []).toEqual([])
    expect(res.valid).toBe(true)
    expect(spec.openapi).toMatch(/^3\.1\./)
  })

  it("is of this version: a release changes `info.version` with package.json", () => {
    expect(spec.info.version).toBe(JSON.parse(readFileSync("package.json", "utf8")).version)
  })

  it("has every route of the daemon, and no other", () => {
    const served = [...routes.flatMap(([method, pattern]) => pathsOf(pattern).map((p) => `${method} ${p}`)), ...pathsOf(ATTACH).map((p) => `POST ${p}`)]
    expect(operations.map((o) => o.name).sort()).toEqual(served.sort())
    // A route written beside these two (another upgrade) would be missed above.
    const written = readFileSync("src/daemon/http.ts", "utf8").match(/\/\^\\\/v1/g)!
    expect(written).toHaveLength(routes.length + 1)
  })

  it("names every operation once, with a tag it declares and its path's parameters", () => {
    const ids = operations.map((o) => o.op.operationId)
    expect(ids.every(Boolean)).toBe(true)
    expect(new Set(ids).size).toBe(ids.length)
    const tags = spec.tags.map((t: any) => t.name)
    for (const o of operations) {
      expect(tags, o.name).toContain(o.op.tags[0])
      const params = [...(o.item.parameters ?? []), ...(o.op.parameters ?? [])].map(deref).filter((p) => p.in === "path").map((p) => p.name)
      expect(params, o.name).toEqual([...o.path.matchAll(/\{(\w+)\}/g)].map((m) => m[1]))
    }
  })
})

function deref(x: any): any {
  if (!x?.$ref) return x
  const to = x.$ref.slice(2).split("/").reduce((o: any, k: string) => o?.[k.replaceAll("~1", "/")], spec)
  if (!to) throw new Error(`nothing at ${x.$ref}`)
  return to
}

/**
 * A schema that refuses the fields it does not name: a field the daemon gives and the file forgets is an error. Closed
 * where it is used, not where it is defined (`open`): a schema that others extend (`allOf`) has to let theirs through.
 */
function closed(s: any, open = false): any {
  if (!s || typeof s !== "object") return s
  const out = { ...s }
  if (s.properties) out.properties = Object.fromEntries(Object.entries(s.properties).map(([k, v]) => [k, closed(v)]))
  for (const k of ["items", "additionalProperties"]) if (s[k]) out[k] = closed(s[k])
  for (const k of ["oneOf", "anyOf"]) if (s[k]) out[k] = s[k].map((x: any) => closed(x, true))
  if (s.allOf) out.allOf = s.allOf.map((x: any) => closed(x, true))
  if (!open && !s.additionalProperties && (s.properties || s.allOf || s.$ref)) out.unevaluatedProperties = false
  return out
}
const ajv = new Ajv2020({ strict: true, strictRequired: false, strictTypes: false, allErrors: true, keywords: ["example"], formats: { "date-time": (s: string) => new Date(s).toISOString() === s } })
const own = (s: any) => JSON.parse(JSON.stringify(s).replaceAll("#/components/schemas/", "spec:"))
for (const [name, s] of Object.entries(spec.components.schemas)) ajv.addSchema({ $id: `spec:${name}`, ...own(closed(s, true)) })
const compiled = new Map<object, ValidateFunction>()
function check(schema: object, value: unknown, what: string) {
  let v = compiled.get(schema)
  if (!v) compiled.set(schema, (v = ajv.compile(own(closed(schema)))))
  if (!v(value)) throw new Error(`${what}: ${ajv.errorsText(v.errors)}\n${JSON.stringify(value, null, 2)}`)
}

it("has examples its own schemas take", () => {
  let seen = 0
  const walk = (o: any) => {
    if (!o || typeof o !== "object") return
    if (o.schema && (o.example !== undefined || o.examples)) for (const e of o.examples ? Object.values<any>(o.examples).map((x) => deref(x).value) : [o.example]) (check(o.schema, e, "an example"), seen++)
    Object.values(o).forEach(walk)
  }
  walk({ paths: spec.paths, responses: spec.components.responses })
  expect(seen).toBeGreaterThan(10)
  // The id a path takes is the one its answer gives.
  const example = (path: string) => spec.paths[path].get.responses["200"].content["application/json"].example.id
  for (const path of ["/v1/snapshots/{id}", "/v1/builds/{id}"]) expect(spec.paths[path].parameters[0].example, path).toBe(example(path))
  // Those no answer uses either: a mistyped keyword in any of them is an error.
  for (const name of Object.keys(spec.components.schemas)) expect(ajv.getSchema(`spec:${name}`), name).toBeTruthy()
})

describe("what the daemon answers", () => {
  const srv = server({ tcp: true })
  let base = ""
  const answered = new Set<string>()
  beforeAll(async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    vi.spyOn(console, "log").mockImplementation(() => {})
    file("meminfo", `MemTotal: ${64 * 1024 ** 2} kB\nMemAvailable: ${48 * 1024 ** 2} kB\n`)
    file("cgroup_root/vms.slice/memory.stat", "file 4096\n")
    file("cgroup_root/vms.slice/memory.events", "oom_kill 2\n")
    for (const [f, t] of Object.entries({ "cpu.stat": "usage_usec 42\n", "memory.current": "8192\n", "memory.peak": "9000\n", "memory.stat": "file 4096\n" })) file(`cgroup_root/vms.slice/box/${f}`, t)
    for (let n = 0; n < 9; n++) for (const way of ["rx", "tx"]) file(`sysfs_net/fcv${n}/statistics/${way}_bytes`, "7\n")
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r))
    base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`
  })
  afterAll(() => void srv.close())

  /** A call, its request and its answer checked against the file: the operation must list the status it got. */
  async function call(method: string, url: string, body?: unknown, want = 200, headers: Record<string, string> = { authorization: "Bearer t0ken" }) {
    const path = url.split("?")[0]!
    const o = operations.find((x) => x.method === method && new RegExp(`^${x.path.replace(/\{\w+\}/g, "[^/]+")}$`).test(path))!
    const sent = o.op.requestBody?.content["application/json"]
    if (sent && want === 200) check(sent.schema, body ?? {}, `${o.name}, its request`)
    const known = [...(o.item.parameters ?? []), ...(o.op.parameters ?? [])].map(deref).filter((p) => p.in === "query").map((p) => p.name)
    for (const k of new URL(url, base).searchParams.keys()) expect(known, o.name).toContain(k)
    const res = await fetch(base + url, { method, headers, body: body === undefined ? undefined : sent ? JSON.stringify(body) : String(body) })
    const got = await res.text()
    expect(res.status, `${o.name}: ${got}`).toBe(want)
    const said = deref(o.op.responses[want])
    expect(said, `${o.name} answers ${want}, which the file does not say`).toBeTruthy()
    const type = res.headers.get("content-type")!.split(";")[0]!
    expect(Object.keys(said.content), o.name).toEqual([type])
    for (const [h, { schema }] of Object.entries<any>(said.headers ?? {})) check(schema, schema.type === "integer" ? Number(res.headers.get(h)) : res.headers.get(h), `${o.name}, ${h}`)
    if (want === 200) answered.add(o.name)
    if (type !== "application/json") return got as any
    const value = JSON.parse(got)
    check(said.content[type].schema, value, `${o.name}, ${want}`)
    return value
  }
  const box = (id: string) => reg().vms[`sbx-${id}`]!

  it("every operation, and every state of a box", async () => {
    await call("GET", "/v1/health")
    // The only answer that says nothing of a machine: its example is the whole of it.
    expect(spec.paths["/v1/sizes"].get.responses["200"].content["application/json"].example).toEqual(await call("GET", "/v1/sizes"))
    const a = await call("POST", "/v1/sandboxes", { image: "node:24", name: "a", env: { K: "secret" }, labels: { l: "1" }, resources: { cpus: 1.5 }, volumes: [{ name: "data", size: 2, mount: "/data" }] })
    expect(a).toMatchObject({ state: "running", env: { K: "…" }, resources: { cpus: 1.5 }, volumes: [{ name: "data", persist: "box" }], starts: 1, timings: { createMs: 1 } })
    await call("POST", "/v1/sandboxes", { image: "node:24", name: "b" })
    // Not waited for: in the query as for the others, or in the body. Either one is enough.
    expect(await call("POST", "/v1/sandboxes", { image: "node:24", name: "c", wait: false })).toMatchObject({ state: "creating", detail: "queued" })
    expect(await call("POST", "/v1/sandboxes?wait=false", { image: "node:24", name: "c2" })).toMatchObject({ state: "creating", detail: "queued" })
    expect(await call("POST", "/v1/sandboxes?wait=true", { image: "node:24", name: "c3", wait: false })).toMatchObject({ state: "creating" })

    expect(await call("POST", "/v1/sandboxes/b/pause")).toMatchObject({ state: "stopped", ram: "saved", tookMs: expect.any(Number) })
    await call("POST", "/v1/sandboxes/b/resume")
    expect(await call("POST", "/v1/sandboxes/b/pause?wait=false")).toMatchObject({ transition: "pausing" })
    await call("POST", "/v1/sandboxes/b/start")
    expect(await call("POST", "/v1/sandboxes/b/stop")).toMatchObject({ state: "stopped", ram: "none" })
    await call("POST", "/v1/sandboxes/b/start?wait=false")
    expect(await call("POST", "/v1/sandboxes/b/fork", { name: "d" })).toMatchObject({ name: "d", from: expect.stringMatching(/^fork:/), pauseMs: 3 })

    // Kept for later, then taken by a restart; names, never a value.
    const later = await call("POST", "/v1/sandboxes/b/update", { apply: "next-boot", size: "default", env: { NEW: "secret", GONE: null }, disks: { root: 50 } })
    expect(later).toMatchObject({ state: "running", size: "small", current: { size: "small", resources: { cpus: 1, memoryMib: 2048 }, env: [] }, pending: { size: "default", resources: { cpus: 2, memoryMib: 4096 }, env: ["NEW"] } })
    const would = await call("POST", "/v1/sandboxes/b/update", { size: "large", env: { NEW: null }, dryRun: true })
    expect(would).toMatchObject({ dryRun: true, restarting: true, pending: { size: "large" }, tookMs: expect.any(Number) })
    expect(await call("POST", "/v1/sandboxes/b/restart", { dryRun: true })).toEqual({ dryRun: true, restarting: true, tookMs: expect.any(Number) })
    expect(await call("GET", "/v1/sandboxes/b")).toMatchObject({ state: "running", starts: later.starts, pending: later.pending })
    expect(await call("POST", "/v1/sandboxes/b/restart?wait=false")).toMatchObject({ state: "stopped", transition: "restarting", pending: { size: "default" } })
    const restarted = await call("POST", "/v1/sandboxes/b/restart", {})
    expect(restarted).toMatchObject({ state: "running", size: "default", env: { NEW: "…" }, current: { size: "default", env: ["NEW"] } })
    expect(restarted.pending).toBeUndefined()
    expect(await call("POST", "/v1/sandboxes/b/update", { env: { NEW: null }, labels: { l: "2" } })).toMatchObject({ state: "running", env: {}, labels: { l: "2" } })
    expect(JSON.stringify([later, restarted])).not.toContain("secret")

    const warm = await call("POST", "/v1/sandboxes/b/snapshots", { name: "warm" })
    expect(warm).toMatchObject({ kind: "memory", state: "ready" })
    expect(await call("POST", "/v1/sandboxes/a/snapshots", { memory: false, disks: ["data"] })).toMatchObject({ kind: "disks", synced: true })
    await call("GET", "/v1/snapshots")
    await call("GET", "/v1/snapshots/warm")
    expect(await call("POST", "/v1/sandboxes", { from: "warm", name: "e" })).toMatchObject({ from: "warm" })
    delete reg().templates[warm.ref]
    expect(await call("GET", "/v1/snapshots/warm")).toMatchObject({ state: "error" })
    await call("DELETE", "/v1/snapshots/warm")

    // The disks to a bucket and back: this one takes every part, and has nothing to give.
    const bucket = http.createServer((req, res) => void req.resume().on("end", () => res.writeHead(req.method === "PUT" ? 200 : 404, { etag: '"e"' }).end()))
    await new Promise<void>((r) => bucket.listen(0, "127.0.0.1", r))
    const object = (name: string) => `http://127.0.0.1:${(bucket.address() as AddressInfo).port}/${name}`
    const cold = await call("POST", "/v1/sandboxes/b/snapshots", { memory: false, name: "cold" })
    expect(cold.disks).toEqual([expect.objectContaining({ name: "root", sizeGb: 20, usedBytes: 4096 }), expect.objectContaining({ name: "workspace" })])
    expect(await call("GET", "/v1/snapshots/cold/export")).toEqual({ state: "none", disks: {} })
    const part = (name: string) => ({ kind: "multipart", uploadId: "u", partSize: 1024 ** 2, parts: [object(name)] })
    const { manifest } = await call("POST", "/v1/snapshots/cold/export", { targets: { root: part("root"), workspace: part("workspace") } })
    expect(manifest).toMatchObject({ image: "node:24", version: 1 })
    await vi.waitFor(async () => expect(await call("GET", "/v1/snapshots/cold/export")).toMatchObject({ state: "done", disks: { root: { state: "done", parts: [{ partNumber: 1, etag: '"e"' }] } } }))
    const { disks } = await call("GET", "/v1/snapshots/cold/export")
    const source = (name: string) => ({ url: object(name), bytes: disks[name].bytes, sha256: disks[name].sha256 })
    const back = await call("POST", "/v1/snapshots/import", { name: "back", manifest, sources: { root: source("root"), workspace: source("workspace") } })
    expect(back).toMatchObject({ imported: true, sandboxId: "", state: "pending", image: "node:24" })
    await vi.waitFor(async () => expect(await call("GET", "/v1/snapshots/back")).toMatchObject({ state: "error", detail: expect.stringContaining("HTTP 404") }))
    await call("DELETE", "/v1/snapshots/back")
    bucket.close()

    expect(await call("POST", "/v1/sandboxes/a/exec", { cmd: "ls", env: { A: "b" }, stdin: "x" })).toMatchObject({ exitCode: 0, stdout: "out", stderr: "err" })
    expect(await call("POST", "/v1/sandboxes/a/exec", { cmd: ["killed"] })).toMatchObject({ exitCode: 137, signal: "killed" })
    expect(await call("POST", "/v1/sandboxes/a/exec", { cmd: "serve", detach: true })).toMatchObject({ pid: 412, log: "/var/log/sbx/412.log" })
    expect(await call("GET", "/v1/sandboxes/a/files?path=/etc/hostname")).toBe("hello")
    expect(await call("PUT", "/v1/sandboxes/a/files?path=/x&mode=600", "abc")).toEqual({ ok: true, path: "/x", bytes: 3 })
    expect(await call("GET", "/v1/sandboxes/a/logs?lines=5")).toContain("bootstrap started")
    expect(await call("POST", "/v1/sandboxes/a/grow")).toMatchObject({ disks: { root: 10, data: 10 }, changed: false })
    expect(await call("POST", "/v1/sandboxes/a/grow", { disk: "data", gb: 20 })).toMatchObject({ changed: true })
    expect(Object.keys(await call("GET", "/v1/sandboxes/a/usage")).length).toBeGreaterThan(5)

    const { id } = await call("POST", "/v1/builds", { image: "node:24", script: "true", registryAuth: { username: "u", password: "p" } })
    expect(await call("GET", `/v1/builds/${id}?cursor=2`)).toMatchObject({ state: "ready", log: "log\n", cursor: 6 })
    const broken = await call("POST", "/v1/builds", { image: "broken", script: "false" })
    expect(await call("GET", `/v1/builds/${broken.id}`)).toMatchObject({ state: "failed", error: expect.any(String) })
    await call("GET", "/v1/builds")
    expect(await call("POST", "/v1/sandboxes", { from: id, name: "f" })).toMatchObject({ image: "node:24" })
    await call("DELETE", `/v1/builds/${id}`)
    await call("GET", "/v1/host")

    // What a box may say of itself, one state after the other.
    const b = await call("GET", "/v1/sandboxes/b")
    const at = "2026-12-31T10:00:00.000Z"
    Object.assign(box(b.id), { frozenAt: at })
    expect(await call("POST", "/v1/sandboxes/b/start")).toMatchObject({ state: "running", frozen: "pool_full" })
    Object.assign(box(b.id), { frozenAt: undefined, state: "stopped", died: { result: "oom-kill", detail: "killed", reason: "oom_killed", at } })
    expect(await call("GET", "/v1/sandboxes/b")).toMatchObject({ state: "error", exit: "oom-kill", reason: "oom_killed", reasonAt: at })
    expect(await call("GET", "/v1/sandboxes/b/usage")).toEqual({ at: expect.any(String) })
    delete reg().vms[`sbx-${b.id}`]
    expect(await call("GET", "/v1/sandboxes/b")).toMatchObject({ state: "missing" })
    await call("GET", "/v1/sandboxes")
    await call("DELETE", "/v1/sandboxes/a")

    // Nothing in the file was left out, the upgrade aside (below).
    expect(operations.map((o) => o.name).filter((n) => !answered.has(n))).toEqual(["POST /v1/sandboxes/{id}/attach"])
  })

  it("its errors, with the code the file gives them", async () => {
    const error = async (status: number, code: string, method: string, url: string, body?: unknown, headers?: Record<string, string>) => expect((await call(method, url, body, status, headers)).error.code).toBe(code)
    await call("POST", "/v1/sandboxes", { image: "node:24", name: "z" })
    for (const o of operations) if (!o.path.endsWith("/attach")) await error(401, "unauthorized", o.method, o.path.replace("{id}", "z"), undefined, {})
    for (const o of operations) {
      if (!o.path.includes("{id}") || o.path.endsWith("/attach")) continue
      await error(404, "not_found", o.method, o.path.replace("{id}", "nobody") + (o.path.endsWith("/files") ? "?path=/x" : ""), o.op.requestBody ? {} : undefined)
    }
    await error(404, "not_found", "GET", "/v1/sandboxes/z/files?path=/nope")
    await error(404, "not_found", "POST", "/v1/sandboxes", { from: "nothing" })
    await error(400, "invalid", "GET", "/v1/sandboxes/z/files")
    await error(400, "invalid", "PUT", "/v1/sandboxes/z/files", "x")
    await error(400, "invalid", "POST", "/v1/sandboxes", {})
    await error(400, "invalid", "POST", "/v1/builds", {})
    await error(400, "invalid", "POST", "/v1/snapshots/import", {})
    await error(400, "invalid", "POST", "/v1/sandboxes/z/exec", {})
    await error(400, "invalid", "POST", "/v1/sandboxes/z/fork", { name: "Not A Name" })
    await error(400, "invalid", "POST", "/v1/sandboxes/z/grow", { gb: 20 })
    await error(400, "invalid", "POST", "/v1/sandboxes/z/update", { image: "node:25" })
    await error(400, "invalid", "POST", "/v1/sandboxes/z/update", { env: { SPUNTO_SANDBOX_ID: null } })
    await error(500, "internal", "POST", "/v1/sandboxes/z/exec", { cmd: ["nope"] })
    for (const o of operations) if (o.op.requestBody?.content["application/json"]) await error(413, "invalid", o.method, o.path.replace("{id}", "z"), { image: "x".repeat(8 * 1024 ** 2) })
    // The pool is the 400, the memory the 409.
    host.poolGb = 1
    await error(400, "invalid", "POST", "/v1/sandboxes", { image: "node:24" })
    const MANIFEST = { format: "firecracker-zfs", version: 1, image: "i", size: "small", volumes: [], disks: [{ name: "root", sizeBytes: 1, usedBytes: 1 }] }
    await error(409, "capacity", "POST", "/v1/snapshots/import", { manifest: MANIFEST, sources: { root: { url: "http://127.0.0.1:1/", bytes: 1, sha256: "0".repeat(64) } } })
    host.poolGb = 100
    file("meminfo", "MemTotal: 1024 kB\nMemAvailable: 1024 kB\n")
    await error(409, "capacity", "POST", "/v1/sandboxes", { image: "node:24" })
    await error(409, "capacity", "POST", "/v1/builds", { image: "node:24", script: "true" })
    await error(409, "capacity", "POST", "/v1/sandboxes/z/fork", {})
    await error(409, "capacity", "POST", "/v1/sandboxes/z/restart", {})
    await error(409, "capacity", "POST", "/v1/sandboxes/z/update", { size: "large" })
    // A restart and an update alone say why they are refused for now, a 409 whose code stays.
    const notNow = async (reason: string | undefined, status = 409) => {
      for (const [op, body] of [["restart", {}], ["restart", { dryRun: true }], ["update", { env: { A: "b" } }], ["update", { env: { A: "b" }, dryRun: true }]] as const) {
        const { error: e } = await call("POST", `/v1/sandboxes/z/${op}`, body, status)
        expect(e).toEqual({ code: "invalid", message: expect.any(String), ...(reason ? { reason } : {}) })
      }
    }
    const { id } = await call("GET", "/v1/sandboxes/z")
    for (const state of ["creating", "stopping"]) {
      Object.assign(box(id), { state })
      await notNow("busy")
    }
    await error(400, "invalid", "POST", "/v1/sandboxes/z/pause")
    for (const state of ["archived", "destroying"]) {
      Object.assign(box(id), { state })
      await notNow(undefined, 400)
    }
    Object.assign(box(id), { state: "running", frozenAt: "2026-12-31T10:00:00.000Z" })
    await notNow("frozen")
    Object.assign(box(id), { frozenAt: undefined })
    await call("POST", "/v1/sandboxes/z/pause")
    await error(400, "invalid", "POST", "/v1/sandboxes/z/pause")
    await notNow("paused")
    // Through the SDK too.
    const z = await Sandbox.get("z", { client: new SandboxClient({ host: base, token: "t0ken" }) })
    await expect(z.restart()).rejects.toMatchObject({ status: 409, code: "invalid", reason: "paused" })
    await expect(z.update({ size: "huge", dryRun: true })).rejects.toMatchObject({ status: 400, code: "invalid", reason: undefined })
    file("meminfo", `MemTotal: ${64 * 1024 ** 2} kB\nMemAvailable: ${48 * 1024 ** 2} kB\n`)
    expect(await z.restart({ dropMemory: true, dryRun: true })).toMatchObject({ dryRun: true, restarting: true })
    expect(z.info.state).toBe("stopped")
    file("meminfo", "MemTotal: 1024 kB\nMemAvailable: 1024 kB\n")
    await error(409, "capacity", "POST", "/v1/sandboxes/z/start")
    await error(409, "capacity", "POST", "/v1/sandboxes/z/resume")
  })

  it("the upgrade of attach, and its refusals", async () => {
    const attach = spec.paths["/v1/sandboxes/{id}/attach"].post.responses
    const upgrade = (id: string, headers: Record<string, string>) =>
      new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
        const req = http.request(`${base}/v1/sandboxes/${id}/attach`, { method: "POST", headers: { Connection: "Upgrade", authorization: "Bearer t0ken", ...headers } })
        req.on("upgrade", (res, socket) => (socket.destroy(), resolve({ status: res.statusCode!, headers: res.headers, body: "" })))
        req.on("response", async (res) => resolve({ status: res.statusCode!, headers: res.headers, body: (await res.toArray()).join("") }))
        req.on("error", reject)
        req.end()
      })
    const ok = await upgrade("z", { Upgrade: "sbx-agent/1" })
    expect(ok).toMatchObject({ status: 101, headers: { upgrade: attach["101"].headers.Upgrade.schema.const } })
    expect(await upgrade("z", { Upgrade: "websocket" })).toMatchObject({ status: 400, body: "" })
    expect(await upgrade("z", { Upgrade: "sbx-agent/1", authorization: "" })).toMatchObject({ status: 401, body: "" })
    const none = await upgrade("nobody", { Upgrade: "sbx-agent/1" })
    expect(none.status).toBe(404)
    check({ $ref: "#/components/schemas/Error" }, JSON.parse(none.body), "attach, 404")
    expect(Object.keys(attach).sort()).toEqual(["101", "400", "401", "404"])
  })
})
