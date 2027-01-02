/** `update` and `restart` of a box that exists (BAC-759): the engine is the real one, the host (systemd, zfs, Firecracker's API) a few lines. */
import { EventEmitter } from "node:events"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { beforeEach, describe, expect, it, vi } from "vitest"

const host = vi.hoisted(() => {
  const { mkdtempSync } = require("node:fs") as typeof import("node:fs")
  const { tmpdir } = require("node:os") as typeof import("node:os")
  const root = mkdtempSync(`${tmpdir()}/fc-update-`)
  for (const [k, v] of Object.entries({ OPT: "opt", STATE: "state", RUN: "run", KVM: "kvm", KERNEL: "opt/kernel", JAILER_BIN: "opt/bin/jailer", ZVOL_DIR: "zvol", MEMINFO: "meminfo", CGROUP_ROOT: "cgroup", MOUNTS: "mounts", SYSFS_NET: "sysnet", KSTAT: "kstat", UDEV_RULES: "udev" })) process.env[`SPUNTO_FC_${k}`] = `${root}/${v}`
  Object.assign(process.env, { SPUNTO_FC_UPLINK: "eth0", SPUNTO_FC_MEM_MIGRATE: "0", SPUNTO_FC_GUEST_BUSYBOX: "0", SPUNTO_FC_PANIC_WATCH_SEC: "3600" })
  return {
    root,
    active: new Set<string>(),
    /** What happened, in order: `stop`, `boot`, `load`, `shutdown`, `zfs set …`. */
    did: [] as string[],
    /** What each boot was given: its machine and its env, as the guest reads it. */
    boots: [] as { memMib: number; vcpus: number; env: string; kind: "boot" | "load" }[],
    machine: undefined as undefined | { mem_size_mib: number; vcpu_count: number },
    loaded: false,
    volsizes: new Map<string, number>(),
    poolFree: 500 * 1024 ** 3,
    slice: { max: 64 * 1024 ** 3, current: 0 },
    /** The API refuses this machine's memory, MiB. */
    refuses: new Set<number>(),
    /** Held until it resolves, before the API answers this path. */
    hold: null as null | { path: RegExp; open: Promise<void> },
    onApi: null as null | ((path: string, body: any) => void),
    /** Before a command answers, which waits for it. */
    onExec: null as null | ((line: string) => Promise<unknown> | undefined),
    /** Right after the registry was written, before the engine does anything else. */
    onSave: null as null | (() => void),
  }
})

vi.mock("node:fs", async (orig) => {
  const actual = await orig<typeof import("node:fs")>()
  const renameSync: typeof actual.renameSync = (from, to) => {
    actual.renameSync(from, to)
    if (to === `${process.env.SPUNTO_FC_STATE}/registry.json`) host.onSave?.()
  }
  return { ...actual, renameSync }
})

vi.mock("node:child_process", async (orig) => {
  const { mkdirSync, writeFileSync } = await import("node:fs")
  const { dirname } = await import("node:path")
  const execFile = (cmd: string, args: string[], _opts: unknown, cb: (err: Error | null, out: string, errOut: string) => void) => {
    const line = `${cmd} ${args.join(" ")}`
    const last = args.at(-1)!
    let out = ""
    let fail = false
    const first = host.onExec?.(line)
    if (cmd === "systemctl" && args[0] === "is-active") fail = !host.active.has(last)
    if (cmd === "systemctl" && args[0] === "stop" && host.active.delete(last)) host.did.push("killed")
    if (cmd === "systemctl" && args[0] === "--version") out = "systemd 255\n"
    if (line.startsWith("systemctl show vms.slice")) out = `MemoryMax=${host.slice.max}\nMemoryCurrent=${host.slice.current}\nControlGroup=/vms.slice\n`
    if (cmd === "systemctl" && args.includes("MainPID")) out = "4242\n"
    if (cmd === "choom") host.did.push(line)
    if (cmd === "zfs" && args[0] === "get") out = `${args.includes("volsize") ? (host.volsizes.get(last) ?? 40 * 1024 ** 3) : args.includes("available") ? host.poolFree : args.includes("mounted") ? "yes" : args.includes("origin") ? "-" : 0}\n`
    if (cmd === "zfs" && args[0] === "set" && args[1]!.startsWith("volsize=")) {
      host.volsizes.set(last, Number(args[1]!.slice(8)))
      host.did.push(`grow ${last.split("/").slice(-2).join("/")} ${Number(args[1]!.slice(8)) / 1024 ** 3}`)
    }
    if (cmd === "systemd-run") {
      host.active.add(args.find((a) => a.startsWith("--unit="))!.slice(7))
      const sock = `${args[args.indexOf("--chroot-base-dir") + 1]}/firecracker/${args[args.indexOf("--id") + 1]}/root/run/api.sock`
      mkdirSync(dirname(sock), { recursive: true })
      writeFileSync(sock, "")
    }
    const answer = () => setImmediate(() => cb(fail ? new Error(`${line} failed`) : null, out, ""))
    if (first) void first.finally(answer)
    else answer()
    return { stdin: { on() {}, end() {} } }
  }
  return { ...(await orig<typeof import("node:child_process")>()), execFile }
})

vi.mock("node:http", async (orig) => {
  const actual = await orig<typeof import("node:http")>()
  const request = (opts: { method: string; path: string; socketPath: string }, cb: (res: EventEmitter & { statusCode: number }) => void) => {
    let body = ""
    const req = Object.assign(new EventEmitter(), {
      write: (b: string) => void (body += b),
      end: () => setImmediate(async () => {
        const given = body ? JSON.parse(body) : undefined
        const unit = `spunto-fc-${opts.socketPath.split("/").at(-4)}`
        host.onApi?.(opts.path, given)
        if (host.hold?.path.test(opts.path)) await host.hold.open
        let refused = false
        if (opts.path === "/machine-config") {
          host.machine = given
          host.loaded = false
          refused = host.refuses.has(given.mem_size_mib)
        }
        if (opts.path === "/snapshot/load") (host.loaded = true), host.did.push("load")
        if (opts.path === "/mmds") host.boots.push({ memMib: host.loaded ? 0 : host.machine!.mem_size_mib, vcpus: host.loaded ? 0 : host.machine!.vcpu_count, env: Buffer.from(given.spunto.env, "base64").toString(), kind: host.loaded ? "load" : "boot" })
        if (given?.action_type === "InstanceStart") host.did.push(`boot ${host.machine!.mem_size_mib}`)
        if (given?.action_type === "SendCtrlAltDel") host.active.delete(unit), host.did.push("shutdown")
        if (opts.path === "/snapshot/create") for (const f of [given.snapshot_path, given.mem_file_path]) writeFileSync(join(dirname(opts.socketPath), "..", f), "x")
        const res = Object.assign(new EventEmitter(), { statusCode: refused ? 400 : 204 })
        cb(res)
        if (refused) res.emit("data", Buffer.from(JSON.stringify({ fault_message: "the memory size is refused" })))
        res.emit("end")
      }),
    })
    return req
  }
  return { ...actual, default: { ...(actual as unknown as { default: object }).default, request }, request }
})

const { engine: fc, _test } = await import("../src/engine")
const { createHash } = await import("node:crypto")
const KERNEL_ID = createHash("sha256").update("").digest("hex").slice(0, 16)
const STATE = process.env.SPUNTO_FC_STATE!
const handle = "sbx-t1"
const unit = `spunto-fc-${handle}`
const file = () => JSON.parse(readFileSync(join(STATE, "registry.json"), "utf8"))
const until = async (fn: () => Promise<boolean> | boolean) => {
  for (let i = 0; i < 1000 && !(await fn()); i++) await new Promise((r) => setTimeout(r, 2))
  expect(await fn()).toBe(true)
}
const desc = () => fc.describe({ handle })
const settled = async () => (await until(async () => !(await desc()).transition), desc())
const SECRET = "s3cret-value"

/** A box in the registry, as a daemon that starts finds it. */
function box(over: Record<string, unknown> = {}, more: Record<string, unknown> = {}) {
  const vm = { handle, sandboxId: "t1", name: "t1", size: "small", image: "i", net: 0, env: { SPUNTO_SANDBOX_TOKEN: "tok", A: "1", B2: "2" }, bootstrap: "true", volumes: [], state: "running", starts: 1, kernel: KERNEL_ID, createdAt: "t", ...over }
  mkdirSync(STATE, { recursive: true })
  rmSync(join(STATE, "registry.json.prev"), { force: true })
  writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: { [handle]: vm }, templates: {}, images: {}, builds: {}, ...more }))
  if (vm.state === "running" || vm.state === "stopping") host.active.add(unit)
  _test.restart()
}
/** The same, its RAM saved. */
function paused() {
  const dir = join(STATE, "mem", handle)
  mkdirSync(dir, { recursive: true })
  for (const f of ["mem", "vmstate"]) writeFileSync(join(dir, f), "x")
  box({ state: "stopped", snapshot: { vmstate: join(dir, "vmstate"), mem: join(dir, "mem"), own: true, loadable: true, kernel: KERNEL_ID, at: "t" } })
  host.active.delete(unit)
}

beforeEach(() => {
  for (const d of ["opt/bin", "run", "cgroup/vms.slice"]) mkdirSync(join(host.root, d), { recursive: true })
  for (const b of ["firecracker", "jailer", "snapshot-editor", "crane", "tini", "busybox"]) writeFileSync(join(host.root, "opt/bin", b), "")
  for (const f of ["opt/kernel", "kvm", "mounts"]) writeFileSync(join(host.root, f), "")
  writeFileSync(join(host.root, "meminfo"), "MemTotal: 33554432 kB\nMemAvailable: 30000000 kB\n")
  writeFileSync(join(host.root, "cgroup/vms.slice/memory.stat"), "file 0\n")
  rmSync(join(host.root, "cgroup/vms.slice", `${unit}.service`), { recursive: true, force: true })
  Object.assign(host, { did: [], boots: [], poolFree: 500 * 1024 ** 3, slice: { max: 64 * 1024 ** 3, current: 0 }, hold: null, onApi: null, onExec: null })
  host.active.clear()
  host.refuses.clear()
  host.volsizes.clear()
  _test.held.length = 0
  delete process.env.SPUNTO_FC_ADMIT_RESERVE_MB
  for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation(() => {})
})

describe("update, then a restart at once", () => {
  it("memory, CPUs and variables in one restart: a clean shutdown, then a boot with all of it", async () => {
    box()
    const r = await fc.update({ handle, apply: "restart", env: { A: SECRET, NEW: "n", B2: null }, resources: { cpus: 3, memoryMib: 3000 } })
    expect(r).toMatchObject({ restarting: true, pending: { size: "small", resources: { cpus: 3, memoryMib: 3000 }, env: ["A", "NEW", "B2"], envRemoved: ["B2"] } })
    // Not in service yet: nothing of it may be taken for done.
    expect(await desc()).toMatchObject({ state: "stopped", transition: "restarting", current: { resources: { cpus: 1, memoryMib: 2048 }, env: ["SPUNTO_SANDBOX_TOKEN", "A", "B2"] }, pending: { resources: { memoryMib: 3000 } } })
    const d = await settled()
    expect(d).toMatchObject({ state: "running", current: { size: "small", resources: { cpus: 3, memoryMib: 3000 }, env: ["SPUNTO_SANDBOX_TOKEN", "A", "NEW"] } })
    expect(d.pending).toBeUndefined()
    expect(host.did).toEqual(["shutdown", "boot 3000"])
    expect(host.boots).toEqual([{ kind: "boot", memMib: 3000, vcpus: 3, env: `SPUNTO_SANDBOX_TOKEN='tok'\nA='${SECRET}'\nNEW='n'\n` }])
    expect(file().updates).toEqual({})
  })

  it("another size is its CPU and its memory; what replaced the old one's goes", async () => {
    box({ resources: { memoryMib: 3000, diskGb: 45 } })
    await fc.update({ handle, apply: "restart", size: "large" })
    expect((await settled()).current).toMatchObject({ size: "large", resources: { cpus: 4, memoryMib: 8192 } })
    expect(file().vms[handle].resources).toEqual({ diskGb: 45 })
    await fc.update({ handle, apply: "restart", size: "nano", resources: { memoryMib: 700 } })
    expect((await settled()).current).toMatchObject({ size: "nano", resources: { cpus: 0.25, memoryMib: 700 } })
  })

  it("no value in an answer, a description, a list or a line of the journal", async () => {
    box()
    const said = [await fc.update({ handle, apply: "next-boot", env: { A: SECRET } }), await desc(), await fc.list(), await fc.list({ compact: true })]
    await fc.restart({ handle })
    said.push(await desc(), await fc.list(), await settled())
    for (const m of ["log", "warn", "error"] as const) said.push((console[m] as unknown as { mock: { calls: unknown[] } }).mock.calls as never)
    expect(JSON.stringify(said)).not.toContain(SECRET)
    expect(JSON.stringify(said)).toContain("env A")
  })

  it("nothing to change: no restart; the same call again neither", async () => {
    box()
    expect(await fc.update({ handle, apply: "restart", env: { A: "1", GONE: null }, size: "small" })).toEqual({ restarting: false })
    expect(host.did).toEqual([])
  })

  it("labels and disks at once, without a restart; a disk never shrinks, nor is anything done then", async () => {
    box({ volumes: [{ name: "data", sizeGb: 40, mount: "/data", persist: "box" }] })
    expect(await fc.update({ handle, apply: "restart", disks: { root: 60, data: 50 }, labels: { "cloud.kind": "service" } })).toEqual({ restarting: false, disks: { root: 60, data: 50 }, resizeInGuest: true })
    expect(host.did).toEqual(["grow vms/sbx-t1-root 60", "grow t1/data 50", "choom -n -250 -p 4242"])
    expect(file().vms[handle].labels).toEqual({ "cloud.kind": "service" })
    host.did = []
    await expect(fc.update({ handle, apply: "restart", disks: { data: 70, root: 50 }, env: { A: "9" } })).rejects.toThrow(/root is larger than 50 GB already/)
    expect(host.did).toEqual([])
    expect((await desc()).pending).toBeUndefined()
  })
})

describe("a refusal touches nothing", () => {
  const refused = async (input: object, message: RegExp) => {
    const before = readFileSync(join(STATE, "registry.json"), "utf8")
    await expect(fc.update({ handle, apply: "restart", ...input } as never)).rejects.toThrow(message)
    expect(host.did).toEqual([])
    expect(readFileSync(join(STATE, "registry.json"), "utf8")).toBe(before)
    expect((await desc()).state).toBe("running")
  }

  it("bounds, names, the image, what the guest cannot be handed", async () => {
    box()
    await refused({ image: "node:25" }, /the image of a sandbox cannot change/)
    await refused({ sizes: "large" }, /sizes: cannot be updated/)
    await refused({ apply: "later" }, /restart.*next-boot/)
    await refused({ size: "huge" }, /no size huge/)
    await refused({ resources: { memoryMib: 100 } }, /out of bounds/)
    await refused({ resources: { diskGb: 60 } }, /disks: \{ root/)
    await refused({ disks: { nope: 60 } }, /no disk named nope/)
    await refused({ env: { "A;reboot": "x" } }, /not an environment variable name/)
    await refused({ env: { A: 1 } }, /a value is a string/)
    await refused({ env: { SPUNTO_SANDBOX_TOKEN: null } }, /nothing starts in a sandbox without it/)
    await refused({ env: { A: "x".repeat(140_000) } }, /too long/)
    await refused({ env: Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`V${i}`, "x".repeat(120_000)])) }, /the env is too long/)
    // `B` goes through the bootstrap, whose length is bounded (guest-env.ts).
    await refused({ env: { B: "x".repeat(125_000) } }, /with this env, the bootstrap is too long/)
    await refused({ labels: { a: 1 } }, /labels/)
  })

  it("the pool nearly full, for a disk; and while it holds the box paused", async () => {
    box()
    host.poolFree = 1024 ** 3
    await refused({ disks: { root: 60 }, env: { A: "2" } }, /disk pool is nearly full/)
    box({ frozenAt: "2026-12-31T10:00:00.000Z" })
    await refused({ env: { A: "2" } }, /holds this sandbox paused/)
    await expect(fc.restart({ handle })).rejects.toThrow(/holds this sandbox paused/)
  })

  it("the memory, what the box holds now counted as free", async () => {
    box()
    // 3 GB free; a large needs 1 GB, an eighth of its 8; with 2.5 GB kept free, 3.5.
    host.slice = { max: 20 * 1024 ** 3, current: 17 * 1024 ** 3 }
    process.env.SPUNTO_FC_ADMIT_RESERVE_MB = "2560"
    box({ labels: { "cloud.kind": "sandbox" } })
    await refused({ size: "large" }, /^not enough memory/)
    await expect(fc.restart({ handle })).rejects.toThrow(/^not enough memory/)
    const cg = join(host.root, "cgroup/vms.slice", `${unit}.service`)
    mkdirSync(cg, { recursive: true })
    writeFileSync(join(cg, "memory.current"), String(1024 ** 3))
    writeFileSync(join(cg, "memory.stat"), "file 0\n")
    expect(await fc.update({ handle, apply: "restart", size: "large" })).toMatchObject({ restarting: true })
    expect((await settled()).current!.size).toBe("large")
  })
})

describe("next-boot", () => {
  it("stops nothing, adds up, and a stop then a start applies it", async () => {
    box()
    expect(await fc.update({ handle, apply: "next-boot", env: { A: "x", C: "c" } })).toMatchObject({ restarting: false, pending: { env: ["A", "C"] } })
    await fc.update({ handle, apply: "next-boot", env: { C: null, B2: null }, size: "default" })
    await fc.update({ handle, apply: "next-boot", env: { A: "y" }, resources: { cpus: 1 } })
    expect(host.did).toEqual([])
    // `C` was never in service: taken away before it came, it is not a change any more.
    expect(await desc()).toMatchObject({ state: "running", current: { size: "small" }, pending: { size: "default", resources: { cpus: 1, memoryMib: 4096 }, env: ["A", "B2"], envRemoved: ["B2"] } })
    await fc.stop({ handle })
    expect((await settled()).pending).toBeDefined()
    await fc.start({ handle })
    expect(host.boots).toEqual([{ kind: "boot", memMib: 4096, vcpus: 1, env: "SPUNTO_SANDBOX_TOKEN='tok'\nA='y'\n" }])
    expect((await desc()).pending).toBeUndefined()
  })

  it("taken back before the boot: nothing waits", async () => {
    box()
    await fc.update({ handle, apply: "next-boot", env: { A: "x" }, size: "large" })
    await fc.update({ handle, apply: "next-boot", env: { A: "1" }, size: "small" })
    expect((await desc()).pending).toBeUndefined()
    expect(file().updates).toEqual({})
  })

  it("does not wait for a pause under way, and a resume gives the box its old env and its old memory", async () => {
    paused()
    await fc.update({ handle, apply: "next-boot", env: { A: "x" }, size: "large" })
    await fc.start({ handle })
    expect(host.boots).toEqual([{ kind: "load", memMib: 0, vcpus: 0, env: "SPUNTO_SANDBOX_TOKEN='tok'\nA='1'\nB2='2'\n" }])
    expect(await desc()).toMatchObject({ state: "running", current: { size: "small" }, pending: { size: "large", env: ["A"] } })
  })

  it("a start whose RAM does not load boots, with what waits", async () => {
    paused()
    await fc.update({ handle, apply: "next-boot", env: { A: "x" }, size: "large" })
    rmSync(join(STATE, "mem", handle, "mem"))
    await fc.start({ handle })
    expect(host.boots).toMatchObject([{ kind: "boot", memMib: 8192, env: expect.stringContaining("A='x'") }])
  })

  it("a fork or a snapshot has the settings in service", async () => {
    box()
    await fc.update({ handle, apply: "next-boot", env: { A: "x" }, size: "large" })
    const { ref } = await fc.snapshotDisks({ handle })
    expect(file().templates[ref]).toMatchObject({ size: "small" })
    expect(file().templates[ref].resources).toBeUndefined()
  })

  it("the start is refused when what waits does not fit, and it goes on waiting", async () => {
    box({ state: "stopped" })
    host.active.delete(unit)
    await fc.update({ handle, apply: "next-boot", size: "xlarge" })
    host.slice = { max: 9 * 1024 ** 3, current: 7.5 * 1024 ** 3 }
    await expect(fc.start({ handle })).rejects.toThrow(/^not enough memory.*xlarge/)
    expect((await desc()).pending).toMatchObject({ size: "xlarge" })
  })
})

describe("dryRun", () => {
  /** What `go` answers or is refused with, and nothing else of it: not a byte of the registry, nothing of the host, no room held. */
  async function untouched<T>(go: () => Promise<T>): Promise<T | string> {
    const registry = () => readFileSync(join(STATE, "registry.json"), "utf8")
    await fc.checkRoom({ sandboxId: "other", size: "nano" })
    const before = registry()
    const held = JSON.stringify(_test.held)
    const active = [...host.active]
    host.did = []
    const out = await go().catch((err: Error) => err.message)
    expect(registry()).toBe(before)
    expect(JSON.stringify(_test.held)).toBe(held)
    expect([...host.active]).toEqual(active)
    expect(host.did).toEqual([])
    return out
  }
  const off = (more = {}) => (box({ state: "stopped" }, more), void host.active.delete(unit))

  it("accepted: what the real call answers, its trace aside", async () => {
    box()
    const input = { handle, apply: "restart" as const, size: "large", env: { A: SECRET, B2: null }, disks: { root: 60 }, labels: { l: "1" } }
    const dry = await untouched(() => fc.update({ ...input, dryRun: true }))
    expect(dry).toEqual({ dryRun: true, restarting: true, pending: { since: expect.any(String), size: "large", resources: { cpus: 4, memoryMib: 8192 }, env: ["A", "B2"], envRemoved: ["B2"] } })
    const real = await fc.update(input)
    expect({ ...real, pending: { ...real.pending, since: "" } }).toMatchObject({ restarting: true, pending: { ...(dry as { pending: object }).pending, since: "" } })
    expect(real.dryRun).toBeUndefined()
    expect((await settled()).current!.size).toBe("large")
  })

  it("an update that restarts nothing says so: nothing to change, labels and disks, the next boot, a box stopped", async () => {
    box()
    expect(await untouched(() => fc.update({ handle, apply: "restart", env: { A: "1" }, dryRun: true }))).toEqual({ dryRun: true, restarting: false })
    expect(await untouched(() => fc.update({ handle, apply: "restart", disks: { root: 60 }, labels: { l: "1" }, dryRun: true }))).toEqual({ dryRun: true, restarting: false })
    expect(await untouched(() => fc.update({ handle, apply: "next-boot", env: { A: "2" }, dryRun: true }))).toMatchObject({ restarting: false, pending: { env: ["A"] } })
    off()
    expect(await untouched(() => fc.update({ handle, apply: "restart", env: { A: "2" }, dryRun: true }))).toMatchObject({ restarting: false, pending: { env: ["A"] } })
  })

  it("does not clear what waits, nor why the last one did not take", async () => {
    const kept = { of: "t", pending: { at: "t", env: { A: "x" } }, failed: { at: "t", reason: "why" } }
    box({}, { updates: { [handle]: kept } })
    expect(await untouched(() => fc.update({ handle, apply: "restart", env: { A: "1" }, dryRun: true }))).toEqual({ dryRun: true, restarting: false })
    expect(await untouched(() => fc.restart({ handle, dryRun: true }))).toEqual({ dryRun: true, restarting: true })
    expect(file().updates[handle]).toEqual(kept)
  })

  it("restart: one that runs, one that is paused, one that is stopped", async () => {
    box()
    expect(await untouched(() => fc.restart({ handle, dryRun: true }))).toEqual({ dryRun: true, restarting: true })
    paused()
    expect(await untouched(() => fc.restart({ handle, dryRun: true }))).toMatch(/paused.*dropMemory/)
    expect(await untouched(() => fc.update({ handle, apply: "restart", env: { A: "x" }, dryRun: true }))).toMatch(/paused.*dropMemory/)
    expect(await untouched(() => fc.restart({ handle, dropMemory: true, dryRun: true }))).toEqual({ dryRun: true, restarting: true })
    off()
    expect(await untouched(() => fc.restart({ handle, dryRun: true }))).toEqual({ dryRun: true, restarting: false })
  })

  it("refused as the real call is, word for word", async () => {
    const same = async (go: (dryRun?: boolean) => Promise<unknown>, message: RegExp) => {
      const dry = await untouched(() => go(true))
      expect(dry).toMatch(message)
      await expect(go()).rejects.toThrow(dry as string)
    }
    const xlarge = { updates: { [handle]: { of: "t", pending: { at: "t", machine: { size: "xlarge" } } } } }
    const full = { max: 9 * 1024 ** 3, current: 7.5 * 1024 ** 3 }
    box()
    await same((dryRun) => fc.update({ handle, apply: "restart", size: "huge", dryRun }), /no size/)
    await same((dryRun) => fc.update({ handle, apply: "restart", env: { B: "x".repeat(125_000) }, dryRun }), /with this env/)
    await same((dryRun) => fc.update({ handle, apply: "restart", labels: { a: 1 } as never, dryRun }), /labels/)
    await same((dryRun) => fc.update({ handle, apply: "restart", disks: { root: 30 }, dryRun }), /already/)
    host.poolFree = 1024 ** 3
    await same((dryRun) => fc.update({ handle, apply: "restart", disks: { root: 60 }, dryRun }), /disk pool is nearly full/)
    host.slice = full
    await same((dryRun) => fc.update({ handle, apply: "restart", size: "xlarge", dryRun }), /^not enough memory/)
    box({}, xlarge)
    await same((dryRun) => fc.restart({ handle, dryRun }), /^not enough memory.*xlarge/)
    off(xlarge)
    await same((dryRun) => fc.restart({ handle, dryRun }), /^not enough memory.*xlarge/)
    box({ frozenAt: "2026-12-31T10:00:00.000Z" })
    await same((dryRun) => fc.restart({ handle, dryRun }), /holds this sandbox paused/)
  })

  it("anything but true or false is refused: never taken for the real call", async () => {
    box()
    for (const dryRun of ["true", 1, null] as never[]) {
      expect(await untouched(() => fc.update({ handle, apply: "restart", env: { A: "x" }, dryRun }))).toMatch(/dryRun: true or false/)
      expect(await untouched(() => fc.restart({ handle, dryRun }))).toMatch(/dryRun: true or false/)
    }
  })
})

describe("an update that comes once the room was looked at", () => {
  /** `input` asked for the next boot while the room in memory is being read. */
  const meanwhile = (input: object) => {
    let asked: Promise<unknown> | undefined
    host.onExec = (line) => (line.startsWith("systemctl show vms.slice") && !asked ? (asked = fc.update({ handle, apply: "next-boot", ...input })) : undefined)
    return () => asked
  }
  const stopped = () => (box({ state: "stopped" }), void host.active.delete(unit))
  const ways: [string, () => void, () => Promise<unknown>][] = [
    ["a start", stopped, () => fc.start({ handle })],
    ["a start whose RAM does not load", () => (paused(), rmSync(join(STATE, "mem", handle, "mem"))), () => fc.start({ handle })],
    ["a restart", box, () => fc.restart({ handle })],
    ["an update", box, () => fc.update({ handle, apply: "restart", env: { N: "n" } })],
  ]
  for (const [what, make, go] of ways) {
    it(`${what}: boots what was looked at, the rest waits for the next one`, async () => {
      make()
      await fc.update({ handle, apply: "next-boot", size: "default", env: { A: "x", C: "c" } })
      const asked = meanwhile({ size: "xlarge", env: { A: "1", D: "d" } })
      await go()
      await asked()
      const d = await settled()
      expect(host.boots.map((b) => b.memMib)).toEqual([4096])
      expect(host.boots[0]!.env).toMatch(/A='x'[^]*C='c'/)
      // `A` was given back the value it had: that too is for the next boot, not lost.
      expect(d).toMatchObject({ state: "running", current: { size: "default" }, pending: { size: "xlarge", env: ["A", "D"] } })
      await fc.restart({ handle })
      expect((await settled()).current).toMatchObject({ size: "xlarge" })
      expect(file().vms[handle].env).toMatchObject({ A: "1", C: "c", D: "d" })
      expect(file().updates).toEqual({})
    })
  }

  it("the boot fails, and the old settings come back: what waits is counted from those", async () => {
    stopped()
    host.refuses.add(4096)
    await fc.update({ handle, apply: "next-boot", size: "default", env: { A: "x" } })
    const asked = meanwhile({ env: { A: "1", D: "d" } })
    await fc.start({ handle })
    await asked()
    expect(await desc()).toMatchObject({ state: "running", current: { size: "small" }, pending: { env: ["D"] }, updateFailed: { update: { size: "default" } } })
  })
})

describe("restart", () => {
  it("a box that runs; one that is stopped is started; an update leaves a stopped one stopped", async () => {
    box()
    expect(await fc.restart({ handle })).toMatchObject({ restarting: true })
    expect((await settled()).state).toBe("running")
    expect(host.did).toEqual(["shutdown", "boot 2048"])
    await fc.stop({ handle })
    await settled()
    host.did = []
    expect(await fc.update({ handle, apply: "restart", env: { A: "x" } })).toMatchObject({ restarting: false, pending: { env: ["A"] } })
    expect(host.did).toEqual([])
    expect((await desc()).state).toBe("stopped")
    expect(await fc.restart({ handle })).toEqual({ restarting: false })
    expect(host.did).toEqual(["boot 2048"])
    expect(await desc()).toMatchObject({ state: "running" })
    expect(host.boots.at(-1)!.env).toContain("A='x'")
  })

  it("refused for now, it says why; for good, or for what was asked, it does not", async () => {
    const why = async (reason: string | undefined, message: RegExp, more: object = {}) => {
      for (const dryRun of [true, undefined])
        for (const go of [() => fc.restart({ handle, dryRun }), () => fc.update({ handle, apply: "restart", env: { A: "x" }, dryRun, ...more })]) {
          const err = await go().catch((e) => e)
          expect(err).toMatchObject({ code: "invalid", message: expect.stringMatching(message) })
          expect(err.reason).toBe(reason)
        }
    }
    // Set up first: what a daemon finds half done as it starts, it ends.
    box()
    await fc.checkRoom({ sandboxId: "other", size: "nano" })
    const { reg } = await import("../src/engine/registry")
    const now = (over: object) => void Object.assign(reg().vms[handle]!, { frozenAt: undefined, stopKind: undefined }, over)
    now({ state: "creating" })
    await why("busy", /still being created/)
    now({ state: "stopping", stopKind: "stop" })
    await why("busy", /is stopping/)
    now({ state: "stopping", stopKind: "pause" })
    await why("busy", /is pausing/)
    now({ state: "running", frozenAt: "2026-12-31T10:00:00.000Z" })
    await why("frozen", /holds this sandbox paused/)
    now({ state: "archived" })
    await why(undefined, /archived: restore it first/)
    now({ state: "destroying" })
    await why(undefined, /being destroyed/)
    paused()
    await why("paused", /is paused/)
    expect(await fc.update({ handle, apply: "restart", size: "huge" }).catch((e) => e.reason)).toBeUndefined()
  })

  it("stopped while its room was looked at: to be asked again", async () => {
    for (const go of [() => fc.restart({ handle }), () => fc.update({ handle, apply: "restart", env: { A: "x" } })]) {
      box()
      let asked: Promise<unknown> | undefined
      host.onExec = (line) => (line.startsWith("systemctl show vms.slice") && !asked ? (asked = fc.stop({ handle })) : undefined)
      await expect(go()).rejects.toMatchObject({ code: "invalid", reason: "busy" })
      expect(await settled()).toMatchObject({ state: "stopped" })
      expect((await desc()).pending).toBeUndefined()
    }
  })

  it("asked twice: one restart; an update meanwhile is refused, or waits for the next boot", async () => {
    box()
    await fc.restart({ handle })
    expect(await fc.restart({ handle })).toEqual({ restarting: true })
    await expect(fc.update({ handle, apply: "restart", env: { A: "x" } })).rejects.toThrow(/already restarting/)
    await expect(fc.pause({ handle })).rejects.toThrow(/already restarting/)
    await fc.update({ handle, apply: "next-boot", env: { A: "x" } })
    expect(await settled()).toMatchObject({ state: "running", pending: { env: ["A"] } })
    expect(host.did).toEqual(["shutdown", "boot 2048"])
    expect(host.boots[0]!.env).toContain("A='1'")
  })

  it("a paused box: refused without dropMemory, its memory still there; with it, shut down with its old env, booted with the new", async () => {
    paused()
    await expect(fc.restart({ handle })).rejects.toThrow(/paused.*dropMemory/)
    await expect(fc.update({ handle, apply: "restart", env: { A: "x" } })).rejects.toThrow(/paused.*dropMemory/)
    expect(await desc()).toMatchObject({ ram: "saved" })
    expect((await desc()).pending).toBeUndefined()
    await fc.update({ handle, apply: "restart", env: { A: "x" }, dropMemory: true })
    expect(await settled()).toMatchObject({ state: "running", ram: "none" })
    expect(host.did).toEqual(["load", "shutdown", "boot 2048"])
    expect(host.boots.map((b) => b.env.includes("A='x'"))).toEqual([false, true])
  })

  it("dead on its own once back, its guest gone or its record not written: said in the words the daemon looks for, never after a stop", async () => {
    box()
    await fc.restart({ handle })
    expect((await settled()).state).toBe("running")
    host.active.delete(unit)
    expect(await desc()).toMatchObject({ state: "stopped", detail: expect.stringContaining("ended without being asked to") })
    for (const halfway of [false, true]) {
      box()
      await fc.restart({ handle })
      if (!halfway) await settled()
      await fc.stop({ handle })
      const d = await settled()
      expect(d.state).toBe("stopped")
      expect(d.detail).not.toContain("without being asked")
    }
  })

  it("a stop that comes meanwhile wins: stopped, and what was asked waits", async () => {
    box()
    let open!: () => void
    host.hold = { path: /actions/, open: new Promise((r) => (open = r)) }
    await fc.update({ handle, apply: "restart", env: { A: "x" } })
    await fc.stop({ handle })
    expect(await desc()).toMatchObject({ state: "stopped", transition: "stopping" })
    open()
    expect(await settled()).toMatchObject({ state: "stopped", pending: { env: ["A"] } })
    expect(host.did).toEqual(["shutdown"])
  })

  it("the same during its boot: it boots, then stops", async () => {
    box()
    let asked: Promise<unknown> | undefined
    host.onApi = (path) => void (path === "/machine-config" && (asked ??= fc.stop({ handle })))
    await fc.update({ handle, apply: "restart", env: { A: "x" } })
    const d = await settled()
    await asked
    expect(d.state).toBe("stopped")
    expect(d.pending).toBeUndefined()
    expect(host.did).toEqual(["shutdown", "boot 2048", "shutdown"])
  })

  /** `go`, held at the API's `path`, with what comes meanwhile. */
  async function during<T>(path: RegExp, go: () => Promise<T>, meanwhile: () => Promise<unknown>) {
    let open!: () => void
    let there!: () => void
    const reached = new Promise<void>((r) => (there = r))
    host.hold = { path, open: new Promise((r) => (open = r)) }
    host.onApi = (p) => void (path.test(p) && there())
    const going = go()
    going.catch(() => {})
    await reached
    await meanwhile().finally(open)
    return going
  }

  it("while a start has the box, paused or stopped: refused, nothing kept of it; what is for later does not wait", async () => {
    for (const make of [paused, () => (box({ state: "stopped" }), void host.active.delete(unit))]) {
      make()
      await during(/snapshot\/load|machine-config/, () => fc.start({ handle }), async () => {
        const before = readFileSync(join(STATE, "registry.json"), "utf8")
        for (const dropMemory of [true, false]) {
          await expect(fc.restart({ handle, dropMemory })).rejects.toMatchObject({ message: expect.stringMatching(/being started: ask again/), code: "invalid", reason: "busy" })
          await expect(fc.update({ handle, apply: "restart", env: { A: "x" }, dropMemory })).rejects.toMatchObject({ message: expect.stringMatching(/being started: ask again/), code: "invalid", reason: "busy" })
        }
        expect(readFileSync(join(STATE, "registry.json"), "utf8")).toBe(before)
        await fc.update({ handle, apply: "next-boot", env: { A: "later" } })
      })
      expect(await desc()).toMatchObject({ state: "running", pending: { env: ["A"] } })
      expect(file().updates[handle].restart).toBeUndefined()
      // Over: asked again, it is done.
      await fc.restart({ handle })
      expect((await settled()).pending).toBeUndefined()
      expect(host.boots.at(-1)!.env).toContain("A='later'")
    }
  })

  it("while a start waits for the box: the same", async () => {
    paused()
    let free!: () => void
    void _test.serial(handle, () => new Promise<void>((r) => (free = r)))
    const start = fc.start({ handle })
    await new Promise((r) => setTimeout(r, 20))
    await expect(fc.restart({ handle, dropMemory: true })).rejects.toThrow(/being started/).finally(() => free())
    await start
    expect(await desc()).toMatchObject({ state: "running" })
  })

  it("while it is being archived, its memory gone to its disk: refused", async () => {
    paused()
    const target = { root: { url: "http://bucket/root" } }
    // The fake host sends nothing: the archive fails after that, the box is stopped.
    await expect(during(/snapshot\/load/, () => fc.archive({ handle, targets: target }), () => expect(fc.restart({ handle, dropMemory: true })).rejects.toMatchObject({ message: expect.stringMatching(/being archived: ask again/), code: "invalid", reason: "busy" }))).rejects.toThrow()
    expect(file().updates?.[handle]).toBeUndefined()
  })

  it("a destroy meanwhile: the box goes, and what waited with it", async () => {
    box()
    await fc.update({ handle, apply: "restart", env: { A: "x" } })
    await fc.destroy({ handle })
    await until(() => !file().vms[handle])
    expect(file().updates).toEqual({})
    expect(host.did.filter((d) => d.startsWith("boot"))).toEqual([])
  })
})

describe("a boot that fails with the new settings", () => {
  it("gives the old ones back and boots them; the reason stays, and does not come back at the next start", async () => {
    box()
    host.refuses.add(8192)
    await fc.update({ handle, apply: "restart", size: "large", env: { A: SECRET } })
    const d = await settled()
    expect(d).toMatchObject({ state: "running", current: { size: "small" }, updateFailed: { reason: expect.stringContaining("the memory size is refused"), update: { size: "large", env: ["A"] } } })
    expect(d.pending).toBeUndefined()
    expect(host.boots.at(-1)).toMatchObject({ memMib: 2048, env: expect.stringContaining("A='1'") })
    expect(JSON.stringify(file())).not.toContain(SECRET)
    // Another one asked for: that reason is over.
    await fc.restart({ handle })
    expect((await settled()).updateFailed).toBeUndefined()
  })

  it("while the old ones boot it is still the same restart: said so, and a stop that comes then wins", async () => {
    box()
    host.refuses.add(8192)
    let seen: Promise<unknown[]> | undefined
    // The second boot, on the old settings.
    host.onApi = (path, given) => void (path === "/machine-config" && given.mem_size_mib === 2048 && (seen ??= (async () => [await desc(), await fc.stop({ handle }), await desc()])()))
    await fc.update({ handle, apply: "restart", size: "large" })
    const d = await settled()
    expect(await seen).toMatchObject([{ transition: "restarting", current: { size: "small" } }, {}, { transition: "stopping" }])
    expect(d).toMatchObject({ state: "stopped", current: { size: "small" }, updateFailed: { update: { size: "large" } } })
    expect(file().updates[handle].restart).toBeUndefined()
  })

  it("the same at a start", async () => {
    box({ state: "stopped" })
    host.active.delete(unit)
    host.refuses.add(8192)
    await fc.update({ handle, apply: "next-boot", size: "large" })
    await fc.start({ handle })
    expect(await desc()).toMatchObject({ state: "running", current: { size: "small" }, updateFailed: { update: { size: "large" } } })
  })

  it("nor with the old ones: stopped, and both reasons said", async () => {
    box()
    host.refuses.add(8192).add(2048)
    await fc.update({ handle, apply: "restart", size: "large" })
    const d = await settled()
    expect(d).toMatchObject({ state: "stopped", current: { size: "small" }, detail: expect.stringContaining("its restart failed") })
    expect(d.updateFailed!.reason).toMatch(/refused.*then, with its settings before/)
    host.refuses.clear()
    await fc.start({ handle })
    expect((await desc()).state).toBe("running")
  })
})

describe("the daemon killed halfway", () => {
  /**
   * The registry at each of its writes during an update, and whether the VMM was there at any moment of it: what a daemon
   * killed then would leave. Taken by the write itself: two of them are less than a millisecond apart, a timer misses some.
   */
  async function everyWrite(go: () => Promise<unknown>) {
    const seen = new Map<string, boolean>()
    let writes = 0
    const keep = () => {
      const registry = readFileSync(join(STATE, "registry.json"), "utf8")
      seen.set(registry, seen.get(registry) || host.active.has(unit))
    }
    keep()
    host.onSave = () => (writes++, keep())
    // A VMM started since the last write.
    host.onApi = keep
    await go()
    await settled()
    host.onSave = host.onApi = null
    // The last one was seen too: else the engine writes its registry another way, and this no longer watches it.
    expect(writes).toBeGreaterThan(0)
    expect([...seen.keys()].at(-1)).toBe(readFileSync(join(STATE, "registry.json"), "utf8"))
    return [...seen]
  }

  it("at any step: the next daemon ends with the box running, on the old settings or the new, never both", async () => {
    box()
    const left = await everyWrite(() => fc.update({ handle, apply: "restart", size: "large", env: { A: "x", B2: null } }))
    expect(left.length).toBeGreaterThan(3)
    const ended = new Set<string>()
    for (const [registry, active] of left) {
      for (const there of new Set([active, false])) {
        // Said running, with no VMM: that is the machine's reboot, not a restart's.
        if (!there && JSON.parse(registry).vms[handle].state === "running") continue
        host.active.clear()
        if (there) host.active.add(unit)
        writeFileSync(join(STATE, "registry.json"), registry)
        _test.restart()
        _test.held.length = 0
        // The first operation sets the host up, and takes up what was left (`describe` alone does not).
        await fc.checkRoom({ sandboxId: "other", size: "nano" })
        const d = await settled()
        expect(d.state).toBe("running")
        expect(d.updateFailed).toBeUndefined()
        const vm = file().vms[handle]
        ended.add(`${vm.size} ${JSON.stringify(vm.env)}`)
        expect(file().updates?.[handle]?.restart).toBeUndefined()
        expect(file().updates?.[handle]?.trying).toBeUndefined()
      }
    }
    for (const e of ended) expect(['small {"SPUNTO_SANDBOX_TOKEN":"tok","A":"1","B2":"2"}', 'large {"SPUNTO_SANDBOX_TOKEN":"tok","A":"x"}']).toContain(e)
    expect(ended.has('large {"SPUNTO_SANDBOX_TOKEN":"tok","A":"x"}')).toBe(true)
  })

  it("at any step of an update that does not boot, the boot on the old settings included: the next ends with the box running on those", async () => {
    box()
    host.refuses.add(8192)
    const left = await everyWrite(() => fc.update({ handle, apply: "restart", size: "large", env: { A: "x" } }))
    const second = left.filter(([registry]) => JSON.parse(registry).updates?.[handle]?.failed && JSON.parse(registry).vms[handle].state === "stopping")
    expect(second.length).toBeGreaterThan(0)
    for (const [registry, active] of left) {
      if (JSON.parse(registry).vms[handle].state === "running") continue
      for (const there of new Set([active, false])) {
        host.active.clear()
        if (there) host.active.add(unit)
        writeFileSync(join(STATE, "registry.json"), registry)
        _test.restart()
        _test.held.length = 0
        await fc.checkRoom({ sandboxId: "other", size: "nano" })
        expect(await settled()).toMatchObject({ state: "running", current: { size: "small" }, updateFailed: { update: { size: "large", env: ["A"] } } })
        expect(file().vms[handle].env.A).toBe("1")
        expect(Object.keys(file().updates[handle]).sort()).toEqual(["failed", "of"])
      }
    }
  })

  it("while trying settings that do not boot: the next daemon goes back to the old ones all the same", async () => {
    box({ size: "large", env: { A: "x" }, state: "stopping", stopKind: "stop", starts: 2 }, { updates: { [handle]: { of: "t", restart: { starts: 1 }, trying: { before: { size: "small", env: { A: "1" } }, change: { at: "t", machine: { size: "large" }, env: { A: "x" } } } } } })
    host.refuses.add(8192)
    await fc.checkRoom({ sandboxId: "other", size: "nano" })
    expect(await settled()).toMatchObject({ state: "running", current: { size: "small" }, updateFailed: { update: { size: "large" } } })
    expect(file().vms[handle].env).toEqual({ A: "1" })
  })
})

describe("an engine from before", () => {
  it("finds its registry as it was: what waits is beside the boxes, never in one", async () => {
    box()
    const before = Object.keys(file().vms[handle])
    await fc.update({ handle, apply: "next-boot", env: { A: SECRET } })
    expect(Object.keys(file().vms[handle]).filter((k) => !before.includes(k))).toEqual([])
    expect(JSON.stringify(file().vms)).not.toContain(SECRET)
  })

  it("stopped the box of a restart, and it was stopped again since: not taken for that restart", async () => {
    box({ state: "stopping", stopKind: "stop", starts: 5 }, { updates: { [handle]: { of: "t", restart: { starts: 1, change: { at: "t", env: { A: "x" } } } } } })
    await fc.checkRoom({ sandboxId: "other", size: "nano" })
    // The change it took along was never applied: it waits again.
    expect(await settled()).toMatchObject({ state: "stopped", pending: { env: ["A"] } })
  })

  it("destroyed the box, and another has its handle: nothing waits for that one", async () => {
    box({ createdAt: "later" }, { updates: { [handle]: { of: "t", pending: { at: "t", env: { A: "x" } } } } })
    expect((await desc()).pending).toBeUndefined()
    await fc.restart({ handle })
    await settled()
    expect(host.boots[0]!.env).toContain("A='1'")
  })
})
