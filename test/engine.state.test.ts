/**
 * The Firecracker backend's state machine against a fake host: `execFile` (systemd, zfs, ip,
 * iptables…) and the Firecracker API on its unix socket are mocked, the provider is the real one.
 */
import { EventEmitter } from "node:events"
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { SpanKind, SpanStatusCode, context, trace } from "@opentelemetry/api"
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks"
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor, type ReadableSpan } from "@opentelemetry/sdk-trace-base"

const host = vi.hoisted(() => {
  const { mkdtempSync } = require("node:fs") as typeof import("node:fs")
  const { tmpdir } = require("node:os") as typeof import("node:os")
  const root = mkdtempSync(`${tmpdir()}/fc-state-`)
  for (const [k, v] of Object.entries({ OPT: "opt", STATE: "state", RUN: "run", KVM: "kvm", KERNEL: "opt/kernels/default", JAILER_BIN: "opt/bin/jailer", ZVOL_DIR: "zvol", MEMINFO: "meminfo", CGROUP_ROOT: "cgroup", MOUNTS: "mounts", SYSFS_NET: "sysnet", KSTAT: "kstat", UDEV_RULES: "udev" })) {
    process.env[`SPUNTO_FC_${k}`] = `${root}/${v}`
  }
  process.env.SPUNTO_FC_UPLINK = "eth0"
  // Moving old memory files in is tested on its own: elsewhere a test's files stay where it put them.
  process.env.SPUNTO_FC_MEM_MIGRATE = "0"
  // The boxes' busybox has its tests (busybox.test.ts): nothing asked of ghcr.io here.
  process.env.SPUNTO_FC_GUEST_BUSYBOX = "0"
  // The pool's watch is tested on its own: no look of its own in the middle of a test.
  process.env.SPUNTO_FC_PANIC_WATCH_SEC = "3600"
  return {
    root,
    /**
     * Units systemd runs right now, by name. A box's VMM running has its API socket in its jail (one
     * from before the jailer: a test writes `<run>/<handle>.sock` too, which wins).
     */
    active: new (class extends Set<string> {
      override add(unit: string) {
        const { mkdirSync, writeFileSync } = require("node:fs") as typeof import("node:fs")
        const h = unit.replace(/^spunto-fc-/, "")
        mkdirSync(`${root}/state/jail/firecracker/${h}/root/run`, { recursive: true })
        writeFileSync(`${root}/state/jail/firecracker/${h}/root/run/api.sock`, "")
        return super.add(unit)
      }
    })(),
    /** Firecracker API calls, in order. */
    api: [] as { method: string; path: string; body: any; given?: any; jail?: string | null }[],
    commands: [] as string[],
    /** Datasets `zfs list` does not find. */
    missing: new Set<string>(),
    /** Per dataset, the volumes under it (`zfs list -t volume -r`), one per line. */
    volumesUnder: new Map<string, string>(),
    /** Unpackers stay up (and say "done" when they go) instead of exiting at once with nothing. */
    slowUnpacker: false,
    /** What the registry says a reference points at (`crane digest`); one it does not have, it cannot say. */
    digests: new Map<string, string>(),
    /** Private references: their digest, said only to a Docker config holding one of these `user:password` (401 otherwise). */
    privateImages: new Map<string, { digest: string; logins: string[] }>(),
    /** The Docker configs `crane digest` was handed, as they were while it ran. */
    dockerConfigs: [] as { dir: string; dirMode: number; mode: number; auths: Record<string, { auth: string }> }[],
    /** Lines an unpacker writes on its console before it goes (crane's error…). */
    unpackerSays: "",
    /** `fallocate --dig-holes` runs until killed (a slow disk), and says so in `commands`. */
    slowDig: false,
    /** Each `fallocate --dig-holes` halves the file while this is above 0 (one fewer each time): a pass that punched something. */
    digShrinks: 0,
    /** zvol sizes in bytes (`zfs set volsize`), 10 GiB for one never set (an image's clone). */
    volsizes: new Map<string, number>(),
    /** What the pool has left, in bytes — or what `zfs get` answers instead of a number. */
    systemd: 255,
    poolFree: (500 * 1024 ** 3) as number | string,
    /** What the pool holds (`used`): 0 is not known, only the fixed reserve applies. */
    poolUsed: 0,
    /** What `firecracker --version` says: before 1.17 there is no drive discard. */
    fcVersion: "Firecracker v1.17.0",
    /** What each clone was cloned from, for `zfs get origin`. */
    origins: new Map<string, string>(),
    /** Commands that fail (a full disk, a broken tool), by their command line. */
    failing: null as RegExp | null,
    /** Run when the VMM is asked for a snapshot (a model deleted meanwhile…). */
    onSnapshot: null as null | (() => void),
    /** Holds the answer of a VMM (its handle, the path) until the promise resolves. */
    onApi: null as null | ((vmm: string, path: string) => Promise<void> | undefined),
    /** VMMs whose held request ends in a timeout, not an answer. */
    timedOut: new Set<string>(),
    /** While set, a command matching it waits for this to resolve. */
    commandGate: null as null | { match: string; open: Promise<void> },
    /** `vms.slice` as systemd shows it, in bytes. */
    slice: { max: 64 * 1024 ** 3, current: 0 },
    /** While set, `zfs destroy` of a dataset matching it waits for this to resolve. */
    destroyGate: null as null | { match: string; open: Promise<void> },
    /** Memory datasets a running box maps a file of: `zfs destroy` says busy. */
    busy: new Set<string>(),
    /** Called with each command line before it runs. */
    onCommand: null as null | ((line: string) => unknown),
    /** What `zfs get property,value` answers for `<dataset>/mem`, as zfs prints it. */
    memProps: "",
    /** Firecracker API paths that answer an error. */
    apiFailing: null as RegExp | null,
    /** Per dataset, what `zfs list -t snapshot -o clones -s createtxg` answers (one line per snapshot, oldest first). */
    snapClones: new Map<string, string>(),
    /** Per dataset, its snapshots' names (`zfs list -t snapshot -o name -d 1`), one per line. */
    snapNames: new Map<string, string>(),
    /** Bind mounts in place (symlinks here), by target. */
    mounts: new Set<string>(),
    /** `stat -L` says a zvol is a block device (230:16), not the file it is here. */
    zvolsAreDevices: false,
    /** Whose a box's tap is, as `ip -d link show tap0` says (empty: nobody's). */
    tapOwner: "",
    /** The port 25 rules in each box's namespace (`iptables -C` finds them, `-I`/`-D` change them), by netns. */
    smtpRules: new Set<string>(),
    /** IFB devices made (`ip link add … type ifb`): `ip link show` finds them. */
    ifbs: new Set<string>(),
  }
})

vi.mock("node:child_process", async (orig) => {
  const actual = await orig<typeof import("node:child_process")>()
  const { mkdirSync, writeFileSync } = await import("node:fs")
  const { dirname } = await import("node:path")
  const { existsSync, renameSync, rmSync } = await import("node:fs")
  // Memory datasets are filesystems: a directory each under STATE/mem, their snapshots copies of it.
  const MEM = "default/spunto/mem/"
  const memPath = (dataset: string) => `${process.env.SPUNTO_FC_STATE}/mem/${dataset.slice(MEM.length)}`
  const snapPath = (snap: string) => `${host.root}/mem-snapshots/${snap.replace(/\//g, "_")}`
  // A copy-on-write copy, as fast: a memory file can be 16 GiB long, all of it a hole.
  const cpSync = (from: string, to: string, _opts?: unknown) => {
    const { readdirSync, readFileSync, statSync, truncateSync, writeFileSync } = require("node:fs") as typeof import("node:fs")
    mkdirSync(to, { recursive: true })
    for (const f of readdirSync(from)) {
      const size = statSync(`${from}/${f}`).size
      writeFileSync(`${to}/${f}`, size > 1024 ** 2 ? "" : readFileSync(`${from}/${f}`))
      if (size > 1024 ** 2) truncateSync(`${to}/${f}`, size)
    }
  }
  const execFile = (cmd: string, args: string[], opts: { env?: Record<string, string> } | undefined, cb: (err: Error | null, out: string, errOut: string) => void) => {
    const line = `${cmd} ${args.join(" ")}`
    host.commands.push(line)
    host.onCommand?.(line)
    // What it runs does what it does without it (`runPaced`).
    if (cmd === "setpriv" && args.length > 3) [cmd, args] = [args[2]!, args.slice(3)]
    let fail = false
    let errOut = ""
    const last = args[args.length - 1]!
    if (cmd === "zfs" && last.startsWith(MEM)) {
      if (args[0] === "list" && !last.includes("@")) fail = !existsSync(memPath(last))
      if (args[0] === "list" && last.includes("@")) fail = !existsSync(snapPath(last))
      if (args[0] === "create") mkdirSync(memPath(last), { recursive: true })
      if (args[0] === "clone") cpSync(snapPath(args[1]!), memPath(last), { recursive: true })
      if (args[0] === "rename") {
        renameSync(memPath(args[1]!), memPath(last))
        if (host.origins.has(args[1]!)) host.origins.set(last, host.origins.get(args[1]!)!)
      }
      if (args[0] === "destroy" && last.includes("@")) rmSync(snapPath(last), { recursive: true, force: true })
      else if (args[0] === "destroy" && host.busy.has(last)) fail = true
      else if (args[0] === "destroy") rmSync(memPath(last), { recursive: true, force: true })
    }
    if (cmd === "zfs" && args[0] === "snapshot") {
      for (const snap of args.slice(1).filter((a) => a.startsWith(MEM))) {
        mkdirSync(dirname(snapPath(snap)), { recursive: true })
        cpSync(memPath(snap.split("@")[0]!), snapPath(snap), { recursive: true })
      }
    }
    let digest = cmd.endsWith("/crane") && args[0] === "digest" ? host.digests.get(args[1]!) : undefined
    if (cmd.endsWith("/crane") && args[0] === "digest") {
      const { readFileSync, statSync } = require("node:fs") as typeof import("node:fs")
      const dir = opts?.env?.DOCKER_CONFIG
      let login: string | undefined
      if (dir) {
        const auths = JSON.parse(readFileSync(`${dir}/config.json`, "utf8")).auths as Record<string, { auth: string }>
        host.dockerConfigs.push({ dir, dirMode: statSync(dir).mode & 0o777, mode: statSync(`${dir}/config.json`).mode & 0o777, auths })
        login = Buffer.from(Object.values(auths)[0]!.auth, "base64").toString()
      }
      const priv = host.privateImages.get(args[1]!)
      if (priv && (!login || !priv.logins.includes(login))) errOut = `GET https://${args[1]!.split("/")[0]}/v2/token?scope=repository%3Ax%3Apull: UNAUTHORIZED: authentication failed`
      else if (priv) digest = priv.digest
      fail = !digest
    }
    if (cmd === "systemctl" && args[0] === "is-active") fail = !host.active.has(args[2]!)
    if (cmd === "systemctl" && args[0] === "stop") host.active.delete(args[1]!)
    if (cmd === "zfs" && args[0] === "list" && host.missing.has(args[args.length - 1]!)) {
      fail = true
      errOut = `cannot open '${last}': dataset does not exist`
    }
    if (cmd === "ip" && args[0] === "link" && args[1] === "show" && args[2]?.startsWith("fcifb")) fail = !host.ifbs.has(args[2])
    if (cmd === "ip" && args[0] === "link" && args[1] === "add" && args.at(-1) === "ifb") host.ifbs.add(args[2]!)
    if (cmd === "ip" && args[0] === "netns" && args.includes("iptables") && line.includes("--dport 25")) {
      const ns = args[2]!
      const op = args[args.indexOf("iptables") + 1]
      if (op === "-C") fail = !host.smtpRules.has(ns)
      if (op === "-I") host.smtpRules.add(ns)
      if (op === "-D") host.smtpRules.delete(ns)
    }
    if (host.failing?.test(line)) fail = true
    // A zvol appears under /dev/zvol.
    if (cmd === "zfs" && args[0] === "clone") host.origins.set(args[2]!, args[1]!)
    if (cmd === "zfs" && (args[0] === "create" || args[0] === "clone")) {
      const zvol = `${process.env.SPUNTO_FC_ZVOL_DIR}/${args[args.length - 1]}`
      mkdirSync(dirname(zvol), { recursive: true })
      writeFileSync(zvol, "")
    }
    if (cmd === "systemd-run") {
      const unit = args.find((a) => a.startsWith("--unit="))!.slice("--unit=".length)
      // An unpacker is gone at once (the fake has no image to unpack) unless told otherwise; a box
      // runs until stopped.
      if (!unit.includes("-unpack-") || host.slowUnpacker) host.active.add(unit)
      const out = args.find((a) => a.startsWith("StandardOutput=append:"))?.slice("StandardOutput=append:".length)
      if (out && unit.includes("-unpack-") && host.slowUnpacker) writeFileSync(out, "::spunto-fc:unpack:done\n")
      if (out && unit.includes("-unpack-") && host.unpackerSays) writeFileSync(out, host.unpackerSays)
      // The API socket appears: in the jail the jailer made, or where launch.sh was told.
      const id = args[args.indexOf("--id") + 1]
      const sock = args.includes("--id") ? `${args[args.indexOf("--chroot-base-dir") + 1]}/firecracker/${id}/root/run/api.sock` : args[args.length - 1]!
      mkdirSync(dirname(sock), { recursive: true })
      writeFileSync(sock, "")
    }
    // A bind mount is a symlink here: what is written through it lands in the host's directory.
    if (cmd === "mount" && args[0] === "--bind") {
      const { symlinkSync } = require("node:fs") as typeof import("node:fs")
      rmSync(last, { recursive: true, force: true })
      symlinkSync(args[args.length - 2]!, last)
      host.mounts.add(last)
    }
    if (cmd === "umount") {
      const { lstatSync, unlinkSync } = require("node:fs") as typeof import("node:fs")
      if (host.mounts.delete(last) && lstatSync(last, { throwIfNoEntry: false })?.isSymbolicLink()) unlinkSync(last)
    }
    // What /proc/self/mounts says of them.
    if (cmd === "mount" || cmd === "umount") writeFileSync(`${host.root}/mounts`, [...host.mounts].map((m) => `/dev/md3 ${m} ext4 rw 0 0\n`).join(""))
    // Never across a mount: a symlink is removed, not followed.
    if (cmd === "rm" && args.includes("--one-file-system")) rmSync(last, { recursive: true, force: true })
    // The unpacker's root disk: made from the host's tar (any binary does here), into `<file>.new`.
    let out = ""
    if (cmd === "bash" && line.includes("command -v tar")) out = "/bin/sh\n"
    if (cmd.endsWith("/crane") && args[0] === "digest" && !fail) out = `${digest}\n`
    if (cmd === "stat") out = args.slice(3).map((f) => (host.zvolsAreDevices && f.includes("/zvol/") ? "block special file e6 10\n" : "regular file 0 0\n")).join("")
    if (cmd === "ip" && args.includes("-d") && host.tapOwner) out = `4: tap0: <UP>\n    tun type tap pi off vnet_hdr on persist on user ${host.tapOwner} group ${host.tapOwner} addrgenmode eui64\n`
    if (cmd === "mkfs.ext4" && args.includes("-d")) writeFileSync(args[args.length - 2]!, "")
    // A memory file copied for a fork: the copy exists.
    if (cmd === "cp") writeFileSync(args[args.length - 1]!, "x")
    if (cmd === "zfs" && args[0] === "get" && args.includes("origin")) out = `${host.origins.get(args[args.length - 1]!) ?? "-"}\n`
    if (cmd === "zfs" && args[0] === "get" && args.includes("volsize")) out = `${host.volsizes.get(args[args.length - 1]!) ?? 10 * 1024 ** 3}\n`
    if (cmd === "zfs" && args[0] === "get" && args.includes("used") && !args.includes("available")) out = `${host.poolUsed}\n`
    if (cmd.endsWith("/firecracker") && args[0] === "--version") out = `${host.fcVersion}\n`
    if (cmd === "zfs" && args[0] === "get" && args.includes("available")) out = `${host.poolFree}\n`
    if (cmd === "zfs" && args[0] === "get" && args.includes("property,value")) out = host.memProps
    if (cmd === "zfs" && args[0] === "get" && args.includes("mounted")) out = "yes\n"
    if (cmd === "zfs" && args[0] === "list" && args.includes("volume") && args.includes("-r")) out = host.volumesUnder.get(last) ?? ""
    if (cmd === "zfs" && args[0] === "list" && args.includes("clones") && !args.includes("createtxg")) out = host.snapClones.get(last) ?? ""
    if (cmd === "zfs" && args[0] === "list" && args.includes("createtxg")) out = host.snapClones.get(last) ?? ""
    if (cmd === "zfs" && args[0] === "list" && args.includes("snapshot") && args.includes("name") && !args.includes("createtxg")) out = host.snapNames.get(last) ?? ""
    if (cmd === "zfs" && args[0] === "set" && args[1]!.startsWith("volsize=")) host.volsizes.set(args[2]!, Number(args[1]!.slice(8)))
    if (cmd === "systemctl" && args[0] === "show" && args.includes("MainPID")) out = `${host.active.has(last) ? 4242 : 0}\n`
    if (cmd === "systemctl" && args[0] === "--version") out = `systemd ${host.systemd} (${host.systemd}.4-1ubuntu8)\n+PAM\n`
    if (cmd === "systemctl" && args[0] === "show" && args[1] === "vms.slice") out = `MemoryMax=${host.slice.max}\nMemoryCurrent=${host.slice.current}\nControlGroup=/vms.slice\n`
    if (cmd === "systemctl" && args[0] === "show" && args.includes("ControlGroup") && args[1] !== "vms.slice") {
      out = args.filter((a) => a.endsWith(".service")).map((u) => `Id=${u}\n${host.active.has(u.replace(/\.service$/, "")) ? `ControlGroup=/vms.slice/${u}\n` : "ControlGroup=\n"}`).join("\n")
    }
    const busy = cmd === "zfs" && args[0] === "destroy" && host.busy.has(last)
    const answer = () => setImmediate(() => cb(fail ? new Error(`${line} failed`) : null, out, fail ? errOut || (busy ? "cannot unmount: target is busy" : "inactive") : ""))
    const child = { stdin: { on() {}, end() {} }, killed: false, kill: () => {} } as { stdin: { on(): void; end(): void }; killed: boolean; kill(): void }
    const gate = host.destroyGate
    if (cmd === "fallocate" && host.digShrinks > 0) {
      host.digShrinks--
      const { statSync, truncateSync } = require("node:fs") as typeof import("node:fs")
      truncateSync(args[args.length - 1]!, Math.floor(statSync(args[args.length - 1]!).size / 2))
    }
    if (cmd === "fallocate" && host.slowDig) {
      child.kill = () => {
        child.killed = true
        host.commands.push(`killed: ${line}`)
        setImmediate(() => cb(new Error("killed"), "", ""))
      }
    } else if (cmd === "zfs" && args[0] === "destroy" && gate && line.includes(gate.match)) void gate.open.then(answer)
    else if (host.commandGate && line.includes(host.commandGate.match)) void host.commandGate.open.then(answer)
    else answer()
    return child
  }
  return { ...actual, execFile }
})

vi.mock("node:http", async (orig) => {
  const actual = await orig<typeof import("node:http")>()
  const { writeFileSync } = await import("node:fs")
  const { basename, dirname, join } = await import("node:path")
  const request = (opts: { method: string; path: string; socketPath: string }, cb: (res: EventEmitter & { statusCode: number }) => void) => {
    const req = new EventEmitter() as EventEmitter & { write(b: string): void; end(): void }
    let body = ""
    req.write = (b) => void (body += b)
    req.end = () =>
      setImmediate(() => {
        const parsed = body ? JSON.parse(body) : undefined
        // A jailed VMM's paths are in its chroot: recorded as the host's files they are (through
        // the binds, symlinks here), alongside what it was given (`jailed`).
        const jail = opts.socketPath.endsWith("/root/run/api.sock") ? opts.socketPath.slice(0, -"/run/api.sock".length) : null
        const { realpathSync } = require("node:fs") as typeof import("node:fs")
        const onHost = (p: string) => (jail && p.startsWith("/mem/") ? join(realpathSync(dirname(`${jail}${p}`)), basename(p)) : p)
        const given = parsed && JSON.parse(JSON.stringify(parsed))
        if (parsed?.snapshot_path) parsed.snapshot_path = onHost(parsed.snapshot_path)
        if (parsed?.mem_file_path) parsed.mem_file_path = onHost(parsed.mem_file_path)
        if (parsed?.mem_backend?.backend_path) parsed.mem_backend.backend_path = onHost(parsed.mem_backend.backend_path)
        host.api.push({ method: opts.method, path: opts.path, body: parsed, given, jail })
        host.commands.push(`api ${opts.method} ${opts.path}${parsed?.state ? ` ${parsed.state}` : ""}`)
        // A snapshot writes its two files.
        if (opts.path === "/snapshot/create") {
          for (const f of [parsed.snapshot_path, parsed.mem_file_path]) writeFileSync(f, "x")
          host.onSnapshot?.()
        }
        // The guest shuts down cleanly and powers off: its VMM exits.
        const vmm = jail ? jail.split("/").at(-2)! : opts.socketPath.split("/").pop()!.replace(/\.sock$/, "")
        if (parsed?.action_type === "SendCtrlAltDel") host.active.delete(`spunto-fc-${vmm}`)
        const failed = host.apiFailing?.test(opts.path)
        const answer = () => {
          if (host.timedOut.delete(vmm)) return void req.emit("error", new Error(`firecracker ${opts.method} ${opts.path} timed out`))
          const res = Object.assign(new EventEmitter(), { statusCode: failed ? 400 : 204 })
          cb(res)
          if (failed) res.emit("data", Buffer.from(JSON.stringify({ fault_message: "refused" })))
          res.emit("end")
        }
        const held = host.onApi?.(vmm, opts.path)
        if (held) void held.then(answer)
        else answer()
      })
    return req
  }
  return { ...actual, default: { ...(actual as unknown as { default: object }).default, request }, request }
})

const { engine: fc, ensureHost, _test, deathOf, bytesOf, vmmPath, scratchProblem, blockDeviceOf, cpuLimits, memoryLimits, jailIdOf, tapOwnerOf, uidOf, netShaping, netClassOf, redirectsTo, smtpOpen, unitCgroups, objsetStats, maxDiskGb } = await import("../src/engine")
const { createHash } = await import("node:crypto")
/** The test kernel is an empty file: what the host computes as its id. */
const KERNEL_ID = createHash("sha256").update("").digest("hex").slice(0, 16)

const STATE = process.env.SPUNTO_FC_STATE!
const handle = "sbx-t1"
const unit = `spunto-fc-${handle}`
const registry = () => JSON.parse(readFileSync(join(STATE, "registry.json"), "utf8"))
const loads = () => host.api.filter((c) => c.path === "/snapshot/load").length
const boots = () => host.api.filter((c) => c.path === "/boot-source").length
const until = async (fn: () => Promise<boolean> | boolean) => {
  for (let i = 0; i < 2000 && !(await fn()); i++) await new Promise((r) => setTimeout(r, 5))
}

beforeEach(() => {
  for (const d of ["opt/bin", "opt/kernels", "state/vms/sbx-t1", "run"]) mkdirSync(join(host.root, d), { recursive: true })
  for (const b of ["firecracker", "jailer", "snapshot-editor", "crane", "tini", "busybox"]) writeFileSync(join(host.root, "opt/bin", b), "")
  writeFileSync(join(host.root, "opt/kernels/default"), "")
  writeFileSync(join(host.root, "kvm"), "")
  writeFileSync(join(host.root, "meminfo"), "MemTotal:       33554432 kB\nMemAvailable:   30000000 kB\n")
  if (!existsSync(join(host.root, "mounts"))) writeFileSync(join(host.root, "mounts"), "")
  mkdirSync(join(host.root, "cgroup/vms.slice"), { recursive: true })
  writeFileSync(join(host.root, "cgroup/vms.slice/memory.stat"), "anon 0\ninactive_file 0\n")
  host.slice = { max: 64 * 1024 ** 3, current: 0 }
  _test.held.length = 0
  host.failing = null
  host.onSnapshot = null
  host.apiFailing = null
  host.poolFree = 500 * 1024 ** 3
})

describe("Firecracker backend — a saved RAM is loaded once", () => {
  it("warm start, VMM killed, then start boots from the disk — never the old RAM over a newer disk", async () => {
    const dir = join(STATE, "vms", handle)
    writeFileSync(join(dir, "vmstate"), "x")
    writeFileSync(join(dir, "mem"), "x")
    const snapshot = { vmstate: join(dir, "vmstate"), mem: join(dir, "mem"), own: true, loadable: true, kernel: KERNEL_ID, at: "t" }
    writeFileSync(
      join(STATE, "registry.json"),
      JSON.stringify({
        vms: { [handle]: { handle, sandboxId: "t1", name: "t1", size: "small", image: "i", net: 0, env: { SPUNTO_SANDBOX_TOKEN: "sbx_x" }, bootstrap: "true", state: "stopped", snapshot, createdAt: "t" } },
        templates: {},
        images: {},
      }),
    )

    // 1. A warm start loads the RAM, and the snapshot is consumed before the box runs.
    await fc.start({ handle })
    expect(loads()).toBe(1)
    expect(boots()).toBe(0)
    expect(registry().vms[handle].snapshot.loadable).toBe(false)
    expect((await fc.describe({ handle })).state).toBe("running")

    // 2. The VMM dies (OOM, host reboot…) without a saveRam.
    host.active.delete(unit)
    expect((await fc.describe({ handle })).state).toBe("stopped")

    // 3. A stop finds no VMM to save: nothing is written, the RAM stays consumed.
    await fc.pause({ handle })
    await until(async () => registry().vms[handle].state === "stopped")
    expect(host.api.filter((c) => c.path === "/snapshot/create")).toHaveLength(0)
    expect((await fc.describe({ handle })).detail).toMatch(/powered off/)

    // 4. The next start boots from the disk.
    await fc.start({ handle })
    expect(loads()).toBe(1)
    expect(boots()).toBe(1)

    // 5. A stop that goes through makes the RAM loadable again — a Diff, the first since the boot:
    // all of its memory, as long as its RAM (§ 15).
    await fc.pause({ handle })
    await until(async () => registry().vms[handle].state === "stopped")
    expect(host.api.filter((c) => c.path === "/snapshot/create").map((c) => c.body.snapshot_type)).toEqual(["Diff"])
    expect(host.commands).toContain(`cp --sparse=always ${join(STATE, "scratch", handle, "stop")} ${join(STATE, "mem", handle, "mem.new")}`)
    expect(host.commands.some((c) => c.includes("snapshot-editor"))).toBe(false)
    expect(registry().vms[handle].snapshot.loadable).toBe(true)
    await fc.start({ handle })
    expect(loads()).toBe(2)

    // 6. Dead again: a rebuild (destroy keeping /workspace) must not load that RAM to shut it down.
    host.active.delete(unit)
    const before = host.api.length
    await fc.destroy({ handle, keepVolumes: true })
    const after = host.api.slice(before).map((c) => c.path)
    expect(after).not.toContain("/snapshot/load")
    expect(after).not.toContain("/actions")
    expect(existsSync(join(STATE, "vms", handle))).toBe(false)
    expect(existsSync(join(STATE, "mem", handle))).toBe(false)
  })
})

describe("Firecracker backend — pause keeps the RAM, stop drops it (RFC 0039 § 20)", () => {
  const running = () => {
    writeFileSync(
      join(STATE, "registry.json"),
      JSON.stringify({ vms: { [handle]: { handle, sandboxId: "t1", name: "t1", size: "small", image: "i", net: 0, env: {}, bootstrap: "true", state: "running", kernel: KERNEL_ID, createdAt: "t" } }, templates: {}, images: {} }),
    )
    _test.restart()
    host.api.length = 0
  }

  it("a pause cut by the end of the daemon, wherever it was, is finished by the next one: the RAM is loaded, never lost", async () => {
    running()
    host.active.add(unit)
    // What each command of the pause finds: the registry on the disk, and whether the VMM is there.
    const cuts: { line: string; registry: string; active: boolean }[] = []
    const cut = (line: string) => cuts.push({ line, registry: readFileSync(join(STATE, "registry.json"), "utf8"), active: host.active.has(unit) })
    host.onCommand = cut
    await fc.pause({ handle })
    await until(async () => registry().vms[handle].state === "stopped")
    host.onCommand = null
    const pausing = cuts.filter((c) => JSON.parse(c.registry).vms[handle].state === "stopping")
    const gone = pausing.filter((c) => c.line.includes(`systemctl stop ${unit}`))
    expect(gone.length).toBeGreaterThan(0)
    // The same, once the VMM has gone.
    for (const c of [...pausing, ...gone.map((c) => ({ ...c, active: false }))]) {
      writeFileSync(join(STATE, "registry.json"), c.registry)
      if (c.active) host.active.add(unit)
      else host.active.delete(unit)
      _test.restart()
      host.api.length = 0
      await fc.start({ handle })
      expect([loads(), boots()], `${c.line} (VMM ${c.active ? "there" : "gone"})`).toEqual([1, 0])
      expect(registry().vms[handle].snapshot.loadable).toBe(false)
    }
  })

  it("a destroy that keeps the volumes, after a pause saved but not finished, never leaves that RAM loadable while the box runs", async () => {
    running()
    host.active.add(unit)
    let saved = ""
    host.onCommand = (line) => { if (line.includes(`systemctl stop ${unit}`)) saved ||= readFileSync(join(STATE, "registry.json"), "utf8") }
    await fc.pause({ handle })
    await until(async () => registry().vms[handle].state === "stopped")
    expect(JSON.parse(saved).vms[handle].snapshot.loadable).toBe(true)
    const cut = JSON.parse(saved)
    Object.assign(cut.vms[handle], { state: "destroying", keepVolumes: true })
    writeFileSync(join(STATE, "registry.json"), JSON.stringify(cut))
    host.active.add(unit)
    _test.restart()
    const seen: boolean[] = []
    host.onApi = (_vmm, path) => { if (path === "/actions") seen.push(registry().vms[handle]?.snapshot?.loadable); return undefined }
    // The host is set up at the first operation: the destroy is taken up then.
    await fc.start({ handle }).catch(() => {})
    await until(async () => !registry().vms[handle])
    host.onApi = null
    host.onCommand = null
    expect(seen).toEqual([false])
  })

  it("a stop shuts the guest down cleanly and keeps no RAM: the next start boots", async () => {
    running()
    host.active.add(unit)
    await fc.stop({ handle })
    // Answered at once, finished on its own: said while it lasts.
    expect(await fc.describe({ handle })).toMatchObject({ state: "stopped", transition: "stopping", detail: "shutting down…" })
    await until(async () => registry().vms[handle].state === "stopped")
    const done = await fc.describe({ handle })
    expect(done).toMatchObject({ state: "stopped", ram: "none" })
    expect(done.transition).toBeUndefined()
    expect(done.detail).toMatch(/powered off/)
    expect(host.api.some((c) => c.body?.action_type === "SendCtrlAltDel")).toBe(true)
    expect(host.api.filter((c) => c.path === "/snapshot/create")).toHaveLength(0)
    await fc.start({ handle })
    expect(loads()).toBe(0)
    expect(boots()).toBe(1)
  })

  it("a pause writes the RAM, says `pausing` until then, and the next start resumes it", async () => {
    running()
    host.active.add(unit)
    await fc.pause({ handle })
    // Answered before the RAM is written: said while it lasts, and nothing else meanwhile.
    expect(await fc.describe({ handle })).toMatchObject({ state: "stopped", transition: "pausing", detail: "saving memory…" })
    await expect(fc.pause({ handle })).rejects.toThrow(/already pausing/)
    await until(async () => registry().vms[handle].state === "stopped")
    expect(await fc.describe({ handle })).toMatchObject({ state: "stopped", ram: "saved" })
    await fc.start({ handle })
    expect(loads()).toBe(1)
    expect(boots()).toBe(0)
  })

  it("a stop of a paused box drops its RAM — loaded once more, so that the disk gets what the page cache held", async () => {
    running()
    host.active.add(unit)
    await fc.pause({ handle })
    await until(async () => registry().vms[handle].state === "stopped")
    expect((await fc.describe({ handle })).ram).toBe("saved")
    await fc.stop({ handle })
    await until(async () => registry().vms[handle].state === "stopped" && !registry().vms[handle].stopKind)
    expect((await fc.describe({ handle })).ram).toBe("none")
    const calls = host.api.map((c) => c.body?.action_type ?? c.path)
    expect(calls.lastIndexOf("SendCtrlAltDel")).toBeGreaterThan(calls.lastIndexOf("/snapshot/load"))
  })

  it("a pause of a box that is not running is refused", async () => {
    running()
    host.active.add(unit)
    await fc.stop({ handle })
    await until(async () => registry().vms[handle].state === "stopped")
    await expect(fc.pause({ handle })).rejects.toThrow(/cannot pause a sandbox that is stopped/)
  })
})

describe("Firecracker backend — one pause at a time", () => {
  const box = (n: number, more: object = {}) => ({ handle: `sbx-q${n}`, sandboxId: `q${n}`, name: `q${n}`, size: "small", image: "i", net: n, env: {}, bootstrap: "true", state: "running", kernel: KERNEL_ID, createdAt: "t", ...more })
  const of = (n: number) => registry().vms[`sbx-q${n}`]
  const pauses = () => host.api.filter((c) => c.path === "/snapshot/create").length
  /** Every box of these running, and the RAM of the first one held in the middle of its write until `open()`. */
  async function oneWriting(...boxes: ReturnType<typeof box>[]) {
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: Object.fromEntries(boxes.map((b) => [b.handle, b])), templates: {}, images: {} }))
    _test.restart()
    host.active.clear()
    for (const b of boxes) host.active.add(`spunto-fc-${b.handle}`)
    await ensureHost()
    host.api.length = 0
    host.commands.length = 0
    let open!: () => void
    const gate = new Promise<void>((r) => (open = r))
    host.onApi = (vmm, path) => (vmm === boxes[0]!.handle && path === "/snapshot/create" ? gate : undefined)
    await fc.pause({ handle: boxes[0]!.handle })
    await until(() => pauses() === 1)
    return open
  }
  afterEach(() => {
    host.onApi = null
    delete process.env.SPUNTO_FC_PAUSE_WRITE_MB_S
    vi.restoreAllMocks()
  })

  it("the second waits for the first, still running meanwhile, and its line says how long", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {})
    const open = await oneWriting(box(1), box(2))
    await fc.pause({ handle: "sbx-q2" })
    await new Promise((r) => setTimeout(r, 50))
    expect(pauses()).toBe(1)
    expect(host.active.has("spunto-fc-sbx-q2")).toBe(true)
    expect(await fc.describe({ handle: "sbx-q2" })).toMatchObject({ state: "stopped", transition: "pausing" })
    open()
    await until(() => of(2).state === "stopped")
    expect([of(1).snapshot.loadable, of(2).snapshot.loadable]).toEqual([true, true])
    // The part others read, then what was added.
    expect(log.mock.calls.flat().join("\n")).toMatch(/sbx-q2: \w+ snapshot in \d+ ms \(RAM written in \d+ ms\), \d+ MB at \d+ MB\/s then \d+ MB\/s into the pool, after [1-9]\d+ ms in the queue/)
  })

  it("a start takes it out of the queue at once: never paused, never booted", async () => {
    const open = await oneWriting(box(1), box(2), box(3))
    await fc.pause({ handle: "sbx-q2" })
    await fc.pause({ handle: "sbx-q3" })
    await fc.start({ handle: "sbx-q2" })
    expect(of(2)).toMatchObject({ state: "running" })
    expect(of(2).stopKind).toBeUndefined()
    expect([loads(), boots(), pauses()]).toEqual([0, 0, 1])
    // Paused again, it takes its place behind the others.
    await fc.pause({ handle: "sbx-q2" })
    open()
    await until(() => of(2).state === "stopped" && of(3).state === "stopped")
    expect(pauses()).toBe(3)
    expect(of(2).snapshot.loadable).toBe(true)
  })

  it("a start right after the pause; and one while the RAM is written, which waits for it", async () => {
    const open = await oneWriting(box(1), box(2))
    // `describe` may never have shown it: the lock is taken, the queue not reached yet.
    await fc.pause({ handle: "sbx-q2" }).then(() => fc.start({ handle: "sbx-q2" }))
    expect(of(2).state).toBe("running")
    const start = fc.start({ handle: "sbx-q1" })
    await new Promise((r) => setTimeout(r, 30))
    expect([of(1).state, loads()]).toEqual(["stopping", 0])
    open()
    await start
    expect([of(1).state, loads(), boots()]).toEqual(["running", 1, 0])
  })

  it("a stop, a destroy do not wait for its turn", async () => {
    const open = await oneWriting(box(1), box(2), box(3))
    await fc.pause({ handle: "sbx-q2" })
    await fc.pause({ handle: "sbx-q3" })
    await fc.stop({ handle: "sbx-q2" })
    await fc.destroy({ handle: "sbx-q3" })
    await until(() => of(2).state === "stopped")
    expect([of(2).snapshot, of(3), pauses()]).toEqual([undefined, undefined, 1])
    open()
    await until(() => of(1).state === "stopped")
  })

  it("a daemon that ends meanwhile: the next one queues them again, and a start lets a box go on, even one left paused and limited", async () => {
    // Here the daemon that ends and the next one are the same process: what the first was writing ends with it.
    const last = await oneWriting(box(1), box(2), box(3))
    await fc.pause({ handle: "sbx-q2" })
    await fc.pause({ handle: "sbx-q3" })
    let open!: () => void
    const gate = new Promise<void>((r) => (open = r))
    host.onApi = (vmm, path) => (path === "/snapshot/create" && vmm !== "sbx-q1" ? gate : undefined)
    host.api.length = 0
    host.commands.length = 0
    _test.restart()
    last()
    await fc.start({ handle: "sbx-q3" })
    expect(of(3).state).toBe("running")
    expect(host.api.filter((c) => c.path === "/vm").map((c) => c.body.state)).toContain("Resumed")
    expect(host.commands).toContain("systemctl set-property --runtime spunto-fc-sbx-q3 IOWriteBandwidthMax=")
    open()
    await until(() => of(1).state === "stopped" && of(2).state === "stopped")
    expect([of(2).snapshot.loadable, loads(), boots()]).toEqual([true, 0, 0])
  })

  it("a start refused for lack of memory lets the next one go, and its line says how many waited", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const open = await oneWriting(box(1), box(2), box(3), box(4, { state: "stopped" }))
    await fc.pause({ handle: "sbx-q2" })
    await fc.pause({ handle: "sbx-q3" })
    host.active.delete("spunto-fc-sbx-q4")
    host.slice = { max: 8 * 1024 ** 3, current: 8 * 1024 ** 3 }
    const refused = fc.start({ handle: "sbx-q4" })
    await expect(refused).rejects.toThrow(/^not enough memory/)
    // Said in the journal only: callers read the error.
    await expect(refused).rejects.not.toThrow(/waiting/)
    expect(warn.mock.calls.flat().join("\n")).toMatch(/sbx-q4 refused .*not enough memory.* — 2 pauses waiting to free theirs, the next one goes now/)
    await until(() => of(2).state === "stopped")
    expect([of(1).state, of(3).state]).toEqual(["stopping", "stopping"])
    open()
    await until(() => of(3).state === "stopped")
  })

  it("with its writes bounded, a refused start lets no second pause go: its line only says how many wait", async () => {
    process.env.SPUNTO_FC_PAUSE_WRITE_MB_S = "120"
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const open = await oneWriting(box(1), box(2), box(4, { state: "stopped" }))
    await fc.pause({ handle: "sbx-q2" })
    host.active.delete("spunto-fc-sbx-q4")
    host.slice = { max: 8 * 1024 ** 3, current: 8 * 1024 ** 3 }
    await expect(fc.start({ handle: "sbx-q4" })).rejects.toThrow(/^not enough memory/)
    expect(warn.mock.calls.flat().join("\n")).toMatch(/sbx-q4 refused .* — 1 pause waiting to free theirs, 1 being written already$/m)
    await new Promise((r) => setTimeout(r, 30))
    expect([of(2).state, pauses()]).toEqual(["stopping", 1])
    open()
    await until(() => of(2).state === "stopped")
  })

  it("the pool panic holds a box that waits, as any that runs", async () => {
    const { poolPanic } = await import("../src/engine/panic")
    vi.spyOn(console, "warn").mockImplementation(() => {})
    const open = await oneWriting(box(1), box(2))
    await fc.pause({ handle: "sbx-q2" })
    host.poolUsed = 500 * 1024 ** 3
    host.poolFree = 1024 ** 3
    try {
      expect((await poolPanic()).paused).toEqual(["sbx-q2"])
      expect(of(2).frozenAt).toBeTruthy()
      // Woken: the panic still holds it.
      host.api.length = 0
      await fc.start({ handle: "sbx-q2" })
      expect(of(2)).toMatchObject({ state: "running" })
      expect(of(2).frozenAt).toBeTruthy()
      expect(host.api).toEqual([])
    } finally {
      host.poolUsed = 0
      host.poolFree = 500 * 1024 ** 3
      open()
    }
    await until(() => of(1).state === "stopped")
  })

  it("SPUNTO_FC_PAUSE_WRITE_MB_S: the box's writes limited for its pause only, and let go before one that failed shuts down; none for a copy", async () => {
    const limits = () => host.commands.filter((c) => c.includes("IOWriteBandwidthMax")).map((c) => c.split("IOWriteBandwidthMax=")[1])
    process.env.SPUNTO_FC_PAUSE_WRITE_MB_S = "120"
    vi.spyOn(console, "error").mockImplementation(() => {})
    const open = await oneWriting(box(1), box(2))
    open()
    await until(() => of(1).state === "stopped")
    expect(limits()).toEqual([`${STATE}/scratch 120000000`, ""])
    expect(host.commands.some((c) => c.startsWith("setpriv --pdeathsig KILL cp --sparse=always"))).toBe(true)
    host.commands.length = 0
    host.apiFailing = /snapshot\/create/
    await fc.pause({ handle: "sbx-q2" })
    await until(() => of(2).state === "stopped")
    expect(of(2).stoppedWhy).toMatch(/could not be saved/)
    const seen = host.commands.filter((c) => c.includes("IOWriteBandwidthMax") || c.includes("Resumed"))
    expect(seen.map((c) => c.replace(/.*IOWriteBandwidthMax=/, ""))).toEqual([`${STATE}/scratch 120000000`, "", "api PATCH /vm Resumed"])
  })

  it("a pause whose RAM could not be kept is a stop from then on: a start waits for it, then boots; a daemon that restarts shuts it down, and says why", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const log = vi.spyOn(console, "log").mockImplementation(() => {})
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const open = await oneWriting(box(1))
    open()
    await until(() => of(1).state === "stopped")
    await fc.start({ handle: "sbx-q1" })
    let down!: () => void
    const gate = new Promise<void>((r) => (down = r))
    let shutting = 0
    host.onApi = (_vmm, path) => (path === "/actions" ? (shutting++, gate) : undefined)
    host.apiFailing = /snapshot\/create/
    host.api.length = 0
    await fc.pause({ handle: "sbx-q1" })
    await until(() => shutting === 1)
    host.apiFailing = null
    expect(of(1)).toMatchObject({ state: "stopping", stopKind: "stop", stoppedWhy: expect.stringMatching(/could not be saved/) })
    expect(await fc.describe({ handle: "sbx-q1" })).toMatchObject({ state: "stopped", transition: "stopping" })
    const before = registry()
    const start = fc.start({ handle: "sbx-q1" })
    await new Promise((r) => setTimeout(r, 30))
    expect([of(1).state, boots(), loads()]).toEqual(["stopping", 0, 0])
    host.onApi = null
    down()
    await start
    expect(of(1)).toMatchObject({ state: "running" })
    expect([of(1).stoppedWhy, of(1).stopKind, boots(), loads()]).toEqual([undefined, undefined, 1, 0])
    expect([...log.mock.calls, ...warn.mock.calls].flat().join("\n")).not.toMatch(/given up|ended without being asked/)
    // The daemon ended during that shutdown instead.
    writeFileSync(join(STATE, "registry.json"), JSON.stringify(before))
    host.active.add("spunto-fc-sbx-q1")
    host.api.length = 0
    _test.restart()
    await ensureHost()
    await until(() => of(1).state === "stopped")
    expect([pauses(), host.api.filter((c) => c.body?.action_type === "SendCtrlAltDel").length]).toEqual([0, 1])
    expect(await fc.describe({ handle: "sbx-q1" })).toMatchObject({ state: "stopped", ram: "none", detail: expect.stringMatching(/could not be saved/) })
    // A stop asked for has no such reason left.
    await fc.start({ handle: "sbx-q1" })
    await fc.stop({ handle: "sbx-q1" })
    await until(() => of(1).state === "stopped")
    expect(of(1).stoppedWhy).toBeUndefined()
  })

  it("a start while its RAM is written: no longer held back, neither this step nor the next; the one behind it gains nothing", async () => {
    const limits = () => host.commands.filter((c) => c.includes("IOWriteBandwidthMax")).map((c) => c.replace(/^.*(sbx-q\d).*IOWriteBandwidthMax=/, "$1 "))
    process.env.SPUNTO_FC_PAUSE_WRITE_MB_S = "120"
    const log = vi.spyOn(console, "log").mockImplementation(() => {})
    const open = await oneWriting(box(1), box(2))
    await fc.pause({ handle: "sbx-q2" })
    const start = fc.start({ handle: "sbx-q1" })
    await until(() => limits().length === 2)
    expect(limits()).toEqual([`sbx-q1 ${STATE}/scratch 120000000`, "sbx-q1 "])
    expect(pauses()).toBe(1)
    open()
    await start
    await until(() => of(2).state === "stopped")
    expect([of(1).state, loads(), boots()]).toEqual(["running", 1, 0])
    // Once each: none reaches the unit of the box started since.
    expect(limits()).toEqual([`sbx-q1 ${STATE}/scratch 120000000`, "sbx-q1 ", `sbx-q2 ${STATE}/scratch 120000000`, "sbx-q2 "])
    expect(host.commands.filter((c) => c.startsWith("setpriv --pdeathsig KILL cp")).map((c) => /sbx-q\d/.exec(c)![0])).toEqual(["sbx-q2"])
    const lines = log.mock.calls.flat().filter((l) => String(l).includes("snapshot in"))
    expect(lines[0]).toMatch(/sbx-q1: .* in the queue, no longer held back for its last \d+ ms: it was asked for; steps: [^;]*$/)
    expect(lines[1]).toMatch(/sbx-q2: .* in the queue; steps: [^;]*$/)
  })

  describe("its RAM written, while the disks take their time (`zpool sync`)", () => {
    const syncs = () => host.commands.filter((c) => c === "zpool sync default").length
    const gone = (n: number) => host.commands.some((c) => c === `systemctl stop spunto-fc-sbx-q${n}`)
    /** The first box held in its `zpool sync`, which fails at the end if asked; the second one, asked for after it, is held in the middle of its write. */
    async function oneSyncing(opts: { fails?: boolean } = {}) {
      const open = await oneWriting(box(1), box(2), box(3))
      let synced!: () => void
      host.commandGate = { match: "zpool sync", open: new Promise<void>((r) => (synced = r)) }
      if (opts.fails) host.failing = /^zpool sync/
      let write!: () => void
      const gate = new Promise<void>((r) => (write = r))
      const first = host.onApi!
      host.onApi = (vmm, path) => (vmm === "sbx-q2" && path === "/snapshot/create" ? gate : first(vmm, path))
      await fc.pause({ handle: "sbx-q2" })
      await fc.pause({ handle: "sbx-q3" })
      expect([pauses(), syncs()]).toEqual([1, 0])
      open()
      await until(() => syncs() === 1 && pauses() === 2)
      // The first one's only: those to come go through.
      host.commandGate = null
      host.failing = null
      return { synced, write }
    }
    afterEach(() => {
      host.commandGate = null
      host.failing = null
    })

    it("the next pause goes, one only; this one is not called saved, nor its VMM ended, before the end of it", async () => {
      const log = vi.spyOn(console, "log").mockImplementation(() => {})
      const { synced, write } = await oneSyncing()
      await new Promise((r) => setTimeout(r, 60))
      expect([pauses(), syncs(), gone(1)]).toEqual([2, 1, false])
      expect([of(1).state, of(1).snapshot?.loadable, host.active.has("spunto-fc-sbx-q1")]).toEqual(["stopping", undefined, true])
      expect(await fc.describe({ handle: "sbx-q1" })).toMatchObject({ state: "stopped", transition: "pausing" })
      const saved: unknown[] = []
      host.onCommand = (line) => line === "systemctl stop spunto-fc-sbx-q1" && saved.push(of(1).snapshot?.loadable)
      synced()
      await until(() => of(1).state === "stopped")
      host.onCommand = null
      expect(saved[0]).toBe(true)
      // Its end gives no turn a second time: the third still waits for the second.
      await new Promise((r) => setTimeout(r, 30))
      expect([pauses(), of(2).state, of(3).state]).toEqual([2, "stopping", "stopping"])
      write()
      await until(() => of(2).state === "stopped" && of(3).state === "stopped")
      expect([1, 2, 3].map((n) => of(n).snapshot.loadable)).toEqual([true, true, true])
      // The steps are the whole of it, and say which one took the time.
      const line = log.mock.calls.flat().map(String).find((l) => /sbx-q1: \w+ snapshot in/.test(l))!
      const steps = [...line.split("; steps: ")[1]!.matchAll(/(\w+) (\d+) ms/g)].map((m) => [m[1]!, Number(m[2])] as const)
      expect(steps.map(([name]) => name)).toEqual(["prepare", "limit", "write", "merge", "unlimit", "sync", "end"])
      expect(Math.abs(steps.reduce((n, [, t]) => n + t, 0) - Number(/snapshot in (\d+) ms/.exec(line)![1]))).toBeLessThanOrEqual(5)
      expect(steps.find(([name]) => name === "sync")![1]).toBeGreaterThanOrEqual(50)
    })

    it("a start waits for it, never given back a box whose VMM is about to go, and loads that RAM", async () => {
      const log = vi.spyOn(console, "log").mockImplementation(() => {})
      const { synced, write } = await oneSyncing()
      const start = fc.start({ handle: "sbx-q1" })
      await new Promise((r) => setTimeout(r, 40))
      expect([of(1).state, loads(), boots()]).toEqual(["stopping", 0, 0])
      synced()
      await start
      expect([of(1).state, loads(), boots()]).toEqual(["running", 1, 0])
      expect(log.mock.calls.flat().join("\n")).not.toMatch(/sbx-q1: its pause had not begun/)
      write()
      await until(() => of(3).state === "stopped")
    })

    it("a destroy waits for it, then leaves nothing; a stop asked for meanwhile changes nothing", async () => {
      const { synced, write } = await oneSyncing()
      await fc.stop({ handle: "sbx-q1" })
      expect(of(1)).toMatchObject({ state: "stopping", stopKind: "pause" })
      const destroy = fc.destroy({ handle: "sbx-q1" })
      await new Promise((r) => setTimeout(r, 40))
      expect([of(1).state, gone(1)]).toEqual(["destroying", false])
      synced()
      await destroy
      expect(of(1)).toBeUndefined()
      expect(host.active.has("spunto-fc-sbx-q1")).toBe(false)
      write()
      await until(() => of(2).state === "stopped" && of(3).state === "stopped")
    })

    it("a sync that fails: its RAM is not kept, it shuts down cleanly and says why; no turn is given twice", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {})
      const { synced, write } = await oneSyncing({ fails: true })
      host.api.length = 0
      const start = fc.start({ handle: "sbx-q1" })
      await new Promise((r) => setTimeout(r, 30))
      expect(of(1).state).toBe("stopping")
      synced()
      await start
      expect(host.api.filter((c) => c.body?.action_type === "SendCtrlAltDel")).toHaveLength(1)
      expect([of(1).state, loads(), boots(), pauses()]).toEqual(["running", 0, 1, 0])
      expect(of(3).state).toBe("stopping")
      write()
      await until(() => of(2).state === "stopped" && of(3).state === "stopped")
      expect([of(2).snapshot.loadable, of(3).snapshot.loadable]).toEqual([true, true])
    })
  })
})

describe("Firecracker backend — a restart of the daemon picks up what it left halfway", () => {
  it("a create that died with it is an error; a stop whose VMM is still there writes its RAM again", async () => {
    const vm = (handle: string, state: string, step?: string) => ({ handle, sandboxId: handle, name: handle, size: "small", image: "i", net: handle === "sbx-c" ? 1 : 2, env: {}, bootstrap: "true", state, step, createdAt: "t" })
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: { "sbx-c": vm("sbx-c", "creating", "pulling and unpacking the image"), "sbx-s": vm("sbx-s", "stopping") }, templates: {}, images: {} }))
    host.active.add("spunto-fc-sbx-s") // paused mid-snapshot, still there
    host.api.length = 0
    _test.restart()
    await ensureHost()
    await until(() => registry().vms["sbx-s"].state === "stopped")

    expect(registry().vms["sbx-c"]).toMatchObject({ state: "error" })
    expect(registry().vms["sbx-c"].error).toMatch(/interrupted at "pulling and unpacking the image"/)
    expect(host.api.filter((c) => c.path === "/snapshot/create")).toHaveLength(1)
    expect(registry().vms["sbx-s"].snapshot.loadable).toBe(true)
    expect(host.active.has("spunto-fc-sbx-s")).toBe(false)
  })
})

describe("Firecracker backend — a new kernel", () => {
  it("a RAM saved under another kernel is loaded once more to shut down cleanly, then the disk boots on the new one", async () => {
    const h = "sbx-k1"
    const dir = join(STATE, "vms", h)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "vmstate"), "x")
    writeFileSync(join(dir, "mem"), "x")
    const vm = { handle: h, sandboxId: "k1", name: "k1", size: "small", image: "i", net: 3, env: { SPUNTO_SANDBOX_TOKEN: "sbx_x" }, bootstrap: "true", state: "stopped", createdAt: "t" }
    // No `kernel`: saved before kernels were tracked (the CI kernel).
    const snapshot = { vmstate: join(dir, "vmstate"), mem: join(dir, "mem"), own: true, loadable: true, at: "t" }
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: { [h]: { ...vm, snapshot } }, templates: {}, images: {} }))
    _test.restart()
    host.api.length = 0

    await fc.start({ handle: h })
    const calls = host.api.map((c) => c.body?.action_type ?? c.path)
    // Loaded, told to shut down, then a boot: in that order.
    expect(calls.indexOf("/snapshot/load")).toBeGreaterThanOrEqual(0)
    expect(calls.indexOf("SendCtrlAltDel")).toBeGreaterThan(calls.indexOf("/snapshot/load"))
    expect(calls.indexOf("/boot-source")).toBeGreaterThan(calls.indexOf("SendCtrlAltDel"))
    expect(registry().vms[h]).toMatchObject({ state: "running", kernel: KERNEL_ID })
    expect(registry().vms[h].snapshot).toBeUndefined()

    // Its next stop records the kernel, and the start after loads it as usual.
    await fc.pause({ handle: h })
    await until(() => registry().vms[h].state === "stopped")
    expect(registry().vms[h].snapshot).toMatchObject({ kernel: KERNEL_ID, loadable: true })
    host.api.length = 0
    await fc.start({ handle: h })
    expect(host.api.map((c) => c.path)).toContain("/snapshot/load")
    expect(host.api.map((c) => c.path)).not.toContain("/boot-source")
  })
})

describe("Firecracker backend — a box's labels", () => {
  it("keeps the platform's labels with the box, and shows them in the operator's list", async () => {
    const labels = { "spunto.sandboxId": "lb1", "spunto.organizationId": "org1", "spunto.url": "https://spunto.net/dashboard/org1/sandboxes/lb1" }
    await fc.create({ sandboxId: "lb1", name: "lb1", image: "img:lb", bootstrap: "true", env: { SPUNTO_SANDBOX_TOKEN: "sbx_x" }, labels })
    expect(registry().vms["sbx-lb1"].labels).toEqual(labels)
    const listed = (await fc.list()) as { vms: { handle: string; labels?: unknown; env: unknown }[] }
    const vm = listed.vms.find((v) => v.handle === "sbx-lb1")!
    expect(vm.labels).toEqual(labels)
    expect(vm.env).toEqual(["SPUNTO_SANDBOX_TOKEN"])
  })
})

describe("Firecracker backend — the compact list", () => {
  it("one short line per box, the real state, the memory held, nothing written", async () => {
    const vm = (n: string, extra: object) => ({ handle: `sbx-${n}`, sandboxId: n, name: `box-${n}`, size: "small", image: "img:cl", net: 40 + n.length, env: { SPUNTO_SANDBOX_TOKEN: "sbx_secret" }, bootstrap: "true", createdAt: "2026-12-01T10:00:00.000Z", ...extra })
    writeFileSync(
      join(STATE, "registry.json"),
      JSON.stringify({
        vms: {
          "sbx-cl1": vm("cl1", { size: "large", state: "running" }),
          // The registry says running, the unit is stopped under its feet (`systemctl stop`).
          "sbx-cl2": vm("cl2", { resources: { memoryMib: 1536 }, state: "running" }),
          "sbx-cl3": vm("cl3", { state: "stopped" }),
        },
        templates: { t1: { ref: "t1" } },
        images: {},
      }),
    )
    host.active.add("spunto-fc-sbx-cl1")
    host.active.add("spunto-fc-sbx-cl2")
    _test.restart()
    host.active.delete("spunto-fc-sbx-cl2")
    const saved = readFileSync(join(STATE, "registry.json"), "utf8")
    const l = (await fc.list({ compact: true })) as { at: string; vms: Record<string, unknown>[]; templates?: unknown }
    expect(l.templates).toBeUndefined()
    const by = Object.fromEntries(l.vms.map((v) => [v.sandboxId as string, v]))
    expect(by.cl1).toMatchObject({ handle: "sbx-cl1", name: "box-cl1", state: "running", registryState: "running", size: "large", memoryMib: 8192, image: "img:cl", createdAt: "2026-12-01T10:00:00.000Z" })
    expect(by.cl2).toMatchObject({ state: "stopped", registryState: "running", memoryMib: 1536 })
    expect(by.cl3).toMatchObject({ state: "stopped", registryState: "stopped", memoryMib: 2048 })
    expect(JSON.stringify(l)).not.toContain("sbx_secret")
    expect(readFileSync(join(STATE, "registry.json"), "utf8")).toBe(saved)
    // Without the option, the operator's full list as before.
    expect(((await fc.list()) as { templates: unknown[] }).templates).toHaveLength(1)
  })
})

describe("Firecracker backend — what the registry says against what is on the disk", () => {
  it("an image recorded ready whose dataset is gone is unpacked again instead of a failed clone", async () => {
    const id = _test.imageIdOf("img:1")
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: {}, templates: {}, images: { [id]: { id, image: "img:1", state: "ready", createdAt: "t" } } }))
    _test.restart()
    host.missing.add(`default/spunto/images/${id}@ready`)
    host.commands.length = 0
    // The fake unpacker never prints its "done": the point is that it is started at all.
    await fc.create({ sandboxId: "o1", name: "o1", image: "img:1", bootstrap: "true", env: { SPUNTO_SANDBOX_TOKEN: "sbx_x" } })
    await until(() => registry().vms["sbx-o1"].state !== "creating")
    expect(registry().images[id]).toBeUndefined()
    expect(host.commands.some((c) => c.startsWith("systemd-run") && c.includes(`--unit=spunto-fc-unpack-${id}`))).toBe(true)
    expect(host.commands.some((c) => c.startsWith(`zfs clone default/spunto/images/${id}@ready`))).toBe(false)
    host.missing.clear()
  })

  it("a build whose disk is gone falls back to the image, and says so in its status", async () => {
    const id = _test.imageIdOf("img:2")
    writeFileSync(
      join(STATE, "registry.json"),
      JSON.stringify({
        vms: {},
        templates: {},
        images: { [id]: { id, image: "img:2", state: "ready", createdAt: "t" } },
        builds: { "bld-b1": { ref: "bld-b1", buildId: "b1", image: "img:2", size: "small", net: 9, state: "ready", phase: "ready", pre: "", post: "", createdAt: "t" } },
      }),
    )
    _test.restart()
    host.missing.add("default/spunto/builds/bld-b1@ready")
    host.commands.length = 0
    await fc.create({ sandboxId: "o2", name: "o2", image: "img:2", from: "bld-b1", bootstrap: "true", env: { SPUNTO_SANDBOX_TOKEN: "sbx_x" } })
    await until(() => registry().vms["sbx-o2"].state !== "creating")
    expect(registry().vms["sbx-o2"].state).toBe("running")
    expect(host.commands).toContain(`zfs clone default/spunto/images/${id}@ready default/spunto/vms/sbx-o2-root`)
    expect(await fc.buildStatus({ ref: "bld-b1" })).toMatchObject({ state: "failed", error: expect.stringMatching(/disk is gone/) })
    host.missing.clear()
  })
})

describe("Firecracker backend — an image that could not be unpacked", () => {
  const disk = (image: string) => `default/spunto/images/${_test.imageIdOf(image)}`
  const make = async (sid: string, image: string) => {
    await fc.create({ sandboxId: sid, name: sid, image, bootstrap: "true", env: { SPUNTO_SANDBOX_TOKEN: "sbx_x" } })
    await until(() => registry().vms[`sbx-${sid}`].state !== "creating")
    return registry().vms[`sbx-${sid}`]
  }
  /** The disk's life, in order: what made it, filled it, took it away. */
  const life = (image: string) => host.commands.filter((c) => c.endsWith(disk(image)) && /^(zfs (create|destroy)|mkfs)/.test(c)).map((c) => c.split(" ").slice(0, c.startsWith("zfs") ? 2 : 1).join(" "))
  beforeEach(() => {
    host.commands.length = 0
    // Nothing there before: the only destroy is the one after the failure.
    host.onCommand = (line) => {
      const [cmd, op] = line.split(" ")
      if (cmd !== "zfs" || !line.includes("/images/") || line.includes("@")) return
      const d = line.split(" ").at(-1)!
      if (op === "create") host.missing.delete(d)
      if (op === "destroy" && !host.failing?.test(line)) host.missing.add(d)
    }
  })
  afterEach(() => {
    host.onCommand = null
    host.failing = null
    host.unpackerSays = ""
    host.slowUnpacker = false
    host.missing.clear()
  })

  it("leaves no disk behind when its unpacker fails, and says the unpacker's error", async () => {
    host.missing.add(disk("left:1"))
    host.unpackerSays = "::spunto-fc:unpack:start\n::spunto-fc:unpack:error:crane export | tar -x exited with 1\n"
    const vm = await make("lf1", "left:1")
    expect(vm.error).toMatch(/could not unpack left:1: crane export/)
    expect(life("left:1")).toEqual(["zfs create", "mkfs.ext4", "zfs destroy"])
    expect(registry().images[_test.imageIdOf("left:1")]).toBeUndefined()
  })

  it("nor when its filesystem could not be made", async () => {
    host.missing.add(disk("left:2"))
    host.failing = /^mkfs\.ext4 /
    expect((await make("lf2", "left:2")).error).toMatch(/mkfs\.ext4/)
    expect(life("left:2")).toEqual(["zfs create", "mkfs.ext4", "zfs destroy"])
  })

  it("destroys nothing when the disk was not made", async () => {
    host.missing.add(disk("left:3"))
    host.failing = /^zfs create .*\/images\//
    expect((await make("lf3", "left:3")).error).toMatch(/zfs create/)
    expect(life("left:3")).toEqual(["zfs create"])
  })

  it("keeps the unpack's error when the disk cannot be destroyed, and the journal says so", async () => {
    host.missing.add(disk("left:4"))
    host.failing = /^(mkfs\.ext4 |zfs destroy .*\/images\/)/
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      expect((await make("lf4", "left:4")).error).toMatch(/mkfs\.ext4/)
      expect(warn.mock.calls.map((c) => String(c[0])).filter((l) => /left:4.*could not be destroyed/.test(l))).toHaveLength(1)
    } finally {
      warn.mockRestore()
    }
  })

  it("asked again while the disk goes: shares the failure, and the next try makes its own disk, which stays", async () => {
    const d = disk("left:5")
    host.missing.add(d)
    host.failing = /^mkfs\.ext4 /
    let open = () => {}
    host.destroyGate = { match: d, open: new Promise<void>((r) => (open = r)) }
    try {
      const first = make("lf5", "left:5")
      await until(() => life("left:5").includes("zfs destroy"))
      const second = make("lf6", "left:5")
      await new Promise((r) => setTimeout(r, 50))
      // One disk, one unpack: the second box waits for the first one's.
      expect(life("left:5")).toEqual(["zfs create", "mkfs.ext4", "zfs destroy"])
      open()
      expect([(await first).state, (await second).state]).toEqual(["error", "error"])
    } finally {
      open()
      host.destroyGate = null
    }
    host.failing = null
    host.unpackerSays = "::spunto-fc:unpack:done\n"
    expect((await make("lf7", "left:5")).state).toBe("running")
    expect(life("left:5")).toEqual(["zfs create", "mkfs.ext4", "zfs destroy", "zfs create", "mkfs.ext4"])
  })
})

describe("Firecracker backend — a tag that moves (`:latest` pushed again)", () => {
  const A = `sha256:${"a".repeat(64)}`
  const B = `sha256:${"b".repeat(64)}`
  const box = async (sid: string, image: string) => {
    await fc.create({ sandboxId: sid, name: sid, image, bootstrap: "true", env: { SPUNTO_SANDBOX_TOKEN: "sbx_x" } })
    // A slow unpacker says "done" once it goes: let it go.
    await until(() => {
      for (const u of host.active) if (u.includes("-unpack-")) host.active.delete(u)
      return registry().vms[`sbx-${sid}`].state !== "creating"
    })
    expect(registry().vms[`sbx-${sid}`].state).toBe("running")
  }
  const unpacked = () => host.api.filter((c) => c.path === "/boot-source" && c.jail?.includes("unpack-")).map((c) => c.body.boot_args as string)
  const cloned = (sid: string) => host.commands.find((c) => c.startsWith("zfs clone") && c.endsWith(`vms/sbx-${sid}-root`))

  it("unpacks what the tag points at now, by digest, and destroys the disk it replaces", async () => {
    // The disk of before: keyed by the reference alone, a `:latest` unpacked days ago.
    const stale = _test.imageIdOf("reg.example/team/base:latest")
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: {}, templates: {}, images: { [stale]: { id: stale, image: "reg.example/team/base:latest", state: "ready", createdAt: "t" } } }))
    _test.restart()
    host.slowUnpacker = true
    host.digests.set("reg.example/team/base:latest", A)
    host.commands.length = 0
    host.api.length = 0
    await box("t1", "reg.example/team/base:latest")
    const fresh = _test.imageIdOf(`reg.example/team/base@${A}`)
    // Pulled by digest, not by tag: what was resolved is what is unpacked.
    expect(unpacked().some((a) => a.includes(`reg.example/team/base@${A}`))).toBe(true)
    expect(cloned("t1")).toBe(`zfs clone default/spunto/images/${fresh}@ready default/spunto/vms/sbx-t1-root`)
    expect(registry().images[fresh]).toMatchObject({ image: "reg.example/team/base:latest", digest: A, state: "ready" })
    expect(host.commands).toContain(`zfs destroy -r default/spunto/images/${stale}`)
    expect(registry().images[stale]).toBeUndefined()
    host.slowUnpacker = false
  })

  it("the same digest again is the same disk: nothing unpacked", async () => {
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: {}, templates: {}, images: {} }))
    _test.restart()
    host.slowUnpacker = true
    host.digests.set("reg.example/team/same:1", A)
    await box("t2", "reg.example/team/same:1")
    host.api.length = 0
    host.commands.length = 0
    await box("t3", "reg.example/team/same:1")
    expect(unpacked()).toEqual([])
    expect(cloned("t3")).toContain(`images/${_test.imageIdOf(`reg.example/team/same@${A}`)}@ready`)
    host.slowUnpacker = false
  })

  it("a registry that cannot answer leaves the newest disk the machine has for that reference", async () => {
    const older = _test.imageIdOf(`reg.example/team/down@${A}`)
    const newer = _test.imageIdOf(`reg.example/team/down@${B}`)
    writeFileSync(
      join(STATE, "registry.json"),
      JSON.stringify({
        vms: {},
        templates: {},
        images: {
          [older]: { id: older, image: "reg.example/team/down:latest", digest: A, state: "ready", createdAt: "2026-11-01T00:00:00.000Z" },
          [newer]: { id: newer, image: "reg.example/team/down:latest", digest: B, state: "ready", createdAt: "2026-11-02T00:00:00.000Z" },
        },
      }),
    )
    _test.restart()
    host.api.length = 0
    host.commands.length = 0
    await box("t4", "reg.example/team/down:latest")
    expect(unpacked()).toEqual([])
    expect(cloned("t4")).toContain(`images/${newer}@ready`)
  })

  it("a reference with a digest already is not asked about", async () => {
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: {}, templates: {}, images: {} }))
    _test.restart()
    host.slowUnpacker = true
    host.commands.length = 0
    await box("t5", `reg.example/team/pinned@${B}`)
    expect(host.commands.some((c) => c.includes("crane digest"))).toBe(false)
    expect(cloned("t5")).toContain(`images/${_test.imageIdOf(`reg.example/team/pinned@${B}`)}@ready`)
    host.slowUnpacker = false
  })
})

describe("Firecracker backend — a private image (`registryAuth`)", () => {
  const A = `sha256:${"c".repeat(64)}`
  const REF = "europe-west1-docker.pkg.dev/proj/repo/app:latest"
  const REGISTRY = "europe-west1-docker.pkg.dev"
  // Two orgs that may read the image, one that may not; a password no output may ever hold.
  const orgA = { registry: REGISTRY, username: "oauth2accesstoken", password: "ya29.org-A-secret-token" }
  const orgB = { registry: REGISTRY, username: "oauth2accesstoken", password: "ya29.org-B-secret-token" }
  const orgC = { registry: REGISTRY, username: "oauth2accesstoken", password: "ya29.org-C-no-access" }
  const secrets = [orgA, orgB, orgC].flatMap((a) => [a.password, Buffer.from(`${a.username}:${a.password}`).toString("base64")])
  const leaks = (text: string) => secrets.filter((x) => text.includes(x))
  const privateId = _test.imageIdOf(`europe-west1-docker.pkg.dev/proj/repo/app@${A}`, true)
  const unpackers = () => host.api.filter((c) => c.jail?.includes("unpack-"))
  const make = async (sid: string, registryAuth?: typeof orgA) => {
    await fc.create({ sandboxId: sid, name: sid, image: REF, bootstrap: "true", env: { SPUNTO_SANDBOX_TOKEN: "sbx_x" }, ...(registryAuth ? { registryAuth } : {}) })
    await until(() => {
      for (const u of host.active) if (u.includes("-unpack-")) host.active.delete(u)
      return registry().vms[`sbx-${sid}`].state !== "creating"
    })
    return registry().vms[`sbx-${sid}`]
  }
  const cloned = (sid: string) => host.commands.find((c) => c.startsWith("zfs clone") && c.endsWith(`vms/sbx-${sid}-root`))

  beforeAll(() => {
    host.privateImages.set(REF, { digest: A, logins: [orgA, orgB].map((a) => `${a.username}:${a.password}`) })
  })

  it("is pulled by digest with its credentials through MMDS: never on a command line, in the registry, a log or the box", async () => {
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: {}, templates: {}, images: {} }))
    _test.restart()
    host.slowUnpacker = true
    host.api.length = 0
    host.commands.length = 0
    host.dockerConfigs.length = 0
    const logs: string[] = []
    const spy = ["log", "warn", "error"].map((m) => vi.spyOn(console, m as "log").mockImplementation((...a: unknown[]) => void logs.push(a.map(String).join(" "))))
    try {
      expect((await make("p1", orgA)).state).toBe("running")
    } finally {
      for (const s of spy) s.mockRestore()
    }
    host.slowUnpacker = false
    expect(cloned("p1")).toBe(`zfs clone default/spunto/images/${privateId}@ready default/spunto/vms/sbx-p1-root`)
    expect(registry().images[privateId]).toMatchObject({ image: REF, digest: A, private: true, state: "ready" })
    // The registry asked with a Docker config of root's alone, gone once it answered.
    expect(host.dockerConfigs).toHaveLength(1)
    expect(host.dockerConfigs[0]).toMatchObject({ dirMode: 0o700, mode: 0o600, auths: { [REGISTRY]: { auth: Buffer.from(`${orgA.username}:${orgA.password}`).toString("base64") } } })
    expect(existsSync(host.dockerConfigs[0]!.dir)).toBe(false)
    // The unpacker: the digest and "auth" on its command line, the credentials in its MMDS only.
    const boot = unpackers().find((c) => c.path === "/boot-source")!.body.boot_args as string
    expect(boot).toMatch(new RegExp(`-- europe-west1-docker.pkg.dev/proj/repo/app@${A} auth$`))
    const mmds = unpackers().find((c) => c.path === "/mmds")!.body
    expect(JSON.parse(Buffer.from(mmds.spunto.auth, "base64").toString())).toEqual({ auths: { [REGISTRY]: { auth: Buffer.from(`${orgA.username}:${orgA.password}`).toString("base64") } } })
    expect(unpackers().find((c) => c.path === "/mmds/config")!.body).toEqual({ version: "V2", network_interfaces: ["eth0"] })
    // Nowhere else: the registry, the host's command lines, the daemon's log, the box's own MMDS.
    expect(leaks(readFileSync(join(STATE, "registry.json"), "utf8"))).toEqual([])
    expect(leaks(host.commands.join("\n"))).toEqual([])
    expect(leaks(logs.join("\n"))).toEqual([])
    expect(leaks(JSON.stringify(host.api.filter((c) => !c.jail?.includes("unpack-"))))).toEqual([])
    expect(leaks(JSON.stringify(await fc.list()))).toEqual([])
  })

  it("serves its disk to another create whose credentials the registry says yes to — each caller asked with its own", async () => {
    host.api.length = 0
    host.dockerConfigs.length = 0
    // The same org again, then another org that may read the image too.
    expect((await make("p2", orgA)).state).toBe("running")
    expect((await make("p3", orgB)).state).toBe("running")
    expect(unpackers()).toEqual([])
    expect(cloned("p2")).toContain(`images/${privateId}@ready`)
    expect(cloned("p3")).toContain(`images/${privateId}@ready`)
    // Org A's yes of a moment ago is not org B's: B was asked about with B's credentials (A's yes, for
    // A's credentials alone, holds a minute: `DIGEST_TTL_MS`).
    expect(host.dockerConfigs.map((c) => Buffer.from(c.auths[REGISTRY]!.auth, "base64").toString())).toEqual([`oauth2accesstoken:${orgB.password}`])
  })

  it("refuses it, clearly, to credentials the registry says no to: the box in error, no disk of the image", async () => {
    host.commands.length = 0
    const vm = await make("p4", orgC)
    expect(vm.state).toBe("error")
    expect(vm.error).toBe(`the registry refuses access to ${REF} with the credentials given for ${REGISTRY}`)
    expect((await fc.describe({ handle: "sbx-p4" })).detail).toMatch(/the registry refuses access/)
    expect(cloned("p4")).toBeUndefined()
    expect(unpackers().filter((c) => c.path === "/boot-source")).toEqual([])
    expect(leaks(readFileSync(join(STATE, "registry.json"), "utf8"))).toEqual([])
  })

  it("never gives it to a create without credentials: an anonymous pull of its own, refused by the registry", async () => {
    host.commands.length = 0
    host.unpackerSays = "::spunto-fc:unpack:start\nError: GET https://europe-west1-docker.pkg.dev/v2/proj/repo/app/manifests/sha256:x: DENIED: Unauthenticated request.\n::spunto-fc:unpack:error:crane export | tar -x exited with 1\n"
    try {
      const vm = await make("p5")
      expect(vm.state).toBe("error")
      expect(vm.error).toBe(`the registry refuses access to ${REF} (a private image: give registryAuth)`)
    } finally {
      host.unpackerSays = ""
    }
    expect(cloned("p5")).toBeUndefined()
    // Its disk is not even what an anonymous create of the reference would fall back on.
    expect(host.commands.some((c) => c.includes(`--unit=spunto-fc-unpack-${_test.imageIdOf(REF)}`))).toBe(true)
  })

  it("takes credentials for the image's registry only, checked at the call", async () => {
    const create = (registryAuth: unknown, image = REF) => fc.create({ sandboxId: "p6", name: "p6", image, bootstrap: "true", env: { SPUNTO_SANDBOX_TOKEN: "sbx_x" }, registryAuth: registryAuth as never })
    await expect(create({ ...orgA, registry: "ghcr.io" })).rejects.toMatchObject({ code: "invalid", message: `registryAuth is for ghcr.io, ${REF} is on ${REGISTRY}` })
    await expect(create({ registry: REGISTRY, username: "u" })).rejects.toMatchObject({ code: "invalid" })
    await expect(create({ ...orgA, password: "a\nb" })).rejects.toMatchObject({ code: "invalid" })
    expect(registry().vms["sbx-p6"]).toBeUndefined()
  })

  it("a build of a private base image pulls it with the build's credentials", async () => {
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: {}, templates: {}, images: {}, builds: {} }))
    _test.restart()
    host.api.length = 0
    const { ref } = await fc.build({ buildId: "pb1", image: REF, script: "true", registryAuth: orgB })
    await until(() => registry().builds[ref].state !== "running")
    const mmds = unpackers().find((c) => c.path === "/mmds")!.body
    expect(Buffer.from(mmds.spunto.auth, "base64").toString()).toContain(Buffer.from(`${orgB.username}:${orgB.password}`).toString("base64"))
    expect(leaks(readFileSync(join(STATE, "registry.json"), "utf8"))).toEqual([])
    await fc.deleteBuild({ ref })
  })
})

describe("Firecracker backend — a build's network and a build deleted halfway", () => {
  const BUILD = { buildId: "b9", image: "img:9", script: "true", bakeKey: "k" }

  it("keeps a failed build's network number until its clean-up is over: a box created meanwhile gets another", async () => {
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: {}, templates: {}, images: {}, builds: {} }))
    _test.restart()
    let open!: () => void
    host.destroyGate = { match: "builds/bld-b9", open: new Promise<void>((r) => (open = r)) }
    host.commands.length = 0
    const { ref } = await fc.build(BUILD)
    const buildNet = registry().builds[ref].net
    // The unpacker fails at once here: the build is failed, its runner stuck in its clean-up.
    await until(() => registry().builds[ref].state === "failed")
    const since = host.commands.length
    await fc.create({ sandboxId: "n1", name: "n1", image: "img:other", bootstrap: "true", env: { SPUNTO_SANDBOX_TOKEN: "sbx_x" } })
    expect(registry().vms["sbx-n1"].net).not.toBe(buildNet)
    open()
    host.destroyGate = null
    await until(() => !_test.buildRuns.has(ref))
    // Its own netns went, nobody else's.
    const after = host.commands.slice(since).filter((c) => c.includes("ip netns del"))
    expect(after.join("\n")).toContain(`ip netns del fc${buildNet} `)
    expect(after.some((c) => c.includes(`ip netns del fc${registry().vms["sbx-n1"].net} `))).toBe(false)
    await fc.destroy({ handle: "sbx-n1" })
  })

  it("a build deleted while its image unpacks makes nothing afterwards, and gives its network back", async () => {
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: {}, templates: {}, images: {}, builds: {} }))
    _test.restart()
    host.slowUnpacker = true
    host.commands.length = 0
    const { ref } = await fc.build({ ...BUILD, buildId: "b10", image: "img:10" })
    const net = registry().builds[ref].net
    const unpacker = () => [...host.active].find((u) => u.includes("-unpack-"))
    await until(() => !!unpacker())
    // Deleted while `ensureImage` runs: answered at once, the runner still going.
    await fc.deleteBuild({ ref })
    expect(registry().builds[ref]).toBeUndefined()
    expect(_test.buildRuns.has(ref)).toBe(true)
    // The image comes out fine; the runner must stop there.
    host.active.delete(unpacker()!)
    await until(() => !_test.buildRuns.has(ref))
    host.slowUnpacker = false
    expect(host.commands.some((c) => c.startsWith("zfs clone") && c.includes(`builds/${ref}`))).toBe(false)
    expect(host.commands.some((c) => c.startsWith("systemd-run") && c.includes(`--unit=spunto-fc-build-${ref}`))).toBe(false)
    expect(registry().builds[ref]).toBeUndefined()
    // Its number is free again: the next box may take it.
    await fc.create({ sandboxId: "n2", name: "n2", image: "img:10", bootstrap: "true", env: { SPUNTO_SANDBOX_TOKEN: "sbx_x" } })
    expect(registry().vms["sbx-n2"].net).toBe(net)
    await fc.destroy({ handle: "sbx-n2" })
  })

  it("a build whose disk is gone is passed over at every create, not only the first", async () => {
    const id = _test.imageIdOf("img:3")
    writeFileSync(
      join(STATE, "registry.json"),
      JSON.stringify({
        vms: {},
        templates: {},
        images: { [id]: { id, image: "img:3", state: "ready", createdAt: "t" } },
        builds: { "bld-b3": { ref: "bld-b3", buildId: "b3", image: "img:3", size: "small", net: 40, state: "ready", phase: "ready", pre: "", post: "", createdAt: "t" } },
      }),
    )
    _test.restart()
    host.missing.add("default/spunto/builds/bld-b3@ready")
    for (const sid of ["r1", "r2"]) {
      await fc.create({ sandboxId: sid, name: sid, image: "img:3", from: "bld-b3", bootstrap: "true", env: { SPUNTO_SANDBOX_TOKEN: "sbx_x" } })
      await until(() => registry().vms[`sbx-${sid}`].state !== "creating")
      expect(registry().vms[`sbx-${sid}`].state).toBe("running")
    }
    host.missing.clear()
  })
})

describe("Firecracker backend — two creates of one box at once", () => {
  const builds = { "bld-tw": { ref: "bld-tw", buildId: "tw", image: "img:a", size: "small", net: 99, state: "ready", phase: "ready", pre: "", post: "", createdAt: "t" } }
  const input = (image: string, extra: object = {}) => ({ sandboxId: "tw", name: "tw", image, from: "bld-tw", bootstrap: "true", env: { SPUNTO_SANDBOX_TOKEN: "sbx_x" }, ...extra })
  const starts = () => host.commands.filter((c) => c.startsWith("systemd-run") && c.includes("--unit=spunto-fc-sbx-tw")).length
  const there: [string, Record<string, unknown>][] = [["none there", {}], ["one in error there", { "sbx-tw": { handle: "sbx-tw", sandboxId: "tw", name: "tw", size: "small", image: "img:old", net: 140, env: {}, bootstrap: "true", state: "error", error: "x", createdAt: "t" } }]]
  for (const [what, vms] of there) {
    it(`${what}: one VMM and one network; the same create is answered with that box, another one refused`, async () => {
      for (const second of ["img:a", "img:b"]) {
        writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms, templates: {}, images: {}, builds }))
        _test.restart()
        host.commands.length = 0
        const [one, two] = await Promise.allSettled([fc.create(input("img:a")), fc.create(input(second))])
        const net = registry().vms["sbx-tw"].net
        expect(one).toMatchObject({ status: "fulfilled", value: { handle: "sbx-tw" } })
        if (second === "img:a") expect(two).toMatchObject({ status: "fulfilled", value: { handle: "sbx-tw" } })
        else expect(two).toMatchObject({ status: "rejected", reason: { code: "invalid", message: expect.stringMatching(/already exists, made from img:a/) } })
        await until(() => registry().vms["sbx-tw"].state !== "creating")
        await new Promise((r) => setTimeout(r, 50))
        expect(registry().vms["sbx-tw"]).toMatchObject({ state: "running", image: "img:a", net })
        expect(starts()).toBe(1)
        // Later too: the same is repeated, another image refused.
        expect(await fc.create(input("img:a"))).toEqual({ handle: "sbx-tw" })
        await expect(fc.create(input("img:b"))).rejects.toMatchObject({ code: "invalid" })
        await expect(fc.create(input("img:a", { previousHandle: "sbx-tw" }))).rejects.toThrow(/already exists/)
        expect(starts()).toBe(1)
        await fc.destroy({ handle: "sbx-tw" })
      }
    })
  }

  it("one that fails once its VMM is started: stopped at once, its network not given to another box before it is torn down", async () => {
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: {}, templates: {}, images: {}, builds }))
    _test.restart()
    host.commands.length = 0
    host.apiFailing = /^\/actions$/
    await fc.create(input("img:a"))
    await until(() => host.commands.includes("systemctl stop spunto-fc-sbx-tw"))
    host.apiFailing = null
    const { net, state } = registry().vms["sbx-tw"]
    expect(state).toBe("error")
    await fc.create({ ...input("img:a"), sandboxId: "tw2", name: "tw2" })
    expect(registry().vms["sbx-tw2"].net).not.toBe(net)
    await until(() => registry().vms["sbx-tw2"].state === "running")
    await fc.create(input("img:a"))
    await until(() => registry().vms["sbx-tw"].state === "running")
    for (const handle of ["sbx-tw", "sbx-tw2"]) await fc.destroy({ handle })
  })

  it("two builds of one recipe at once: one builder", async () => {
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: {}, templates: {}, images: {}, builds: {} }))
    _test.restart()
    const nets: number[] = []
    const build = () => fc.build({ buildId: "twb", image: "img:a", steps: [] } as never).then(() => nets.push(registry().builds["bld-twb"].net))
    await Promise.all([build(), build()])
    expect(new Set(nets).size).toBe(1)
    expect(Object.keys(registry().builds)).toEqual(["bld-twb"])
    await until(() => registry().builds["bld-twb"].state !== "running")
  })
})

describe("Firecracker backend — fork: a copy of a running box, its processes included", () => {
  const box = (h: string, net: number, extra: Record<string, unknown> = {}) => ({
    handle: h,
    sandboxId: h.replace(/^sbx-/, ""),
    name: h,
    size: "small",
    image: "i",
    net,
    env: { SPUNTO_SANDBOX_TOKEN: `sbx_${h}` },
    bootstrap: "true",
    state: "running",
    createdAt: "t",
    ...extra,
  })

  it("a box booted from its disk: a Full while paused, which becomes its own base; the copy loads it as its own RAM, a new identity", async () => {
    const src = "sbx-fs1"
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: { [src]: box(src, 50, { kernel: KERNEL_ID }) }, templates: {}, images: {}, builds: {} }))
    _test.restart()
    host.active.add(`spunto-fc-${src}`)
    host.api.length = 0
    host.commands.length = 0
    const { ref, ram } = (await fc.fork({ handle: src })) as { ref: string; ram?: string }
    expect(ref).toMatch(/^frk-fs1-/)
    expect(ram).toBe("Full")
    // Paused, written, resumed — in that order, the disks snapshotted while paused.
    const seq = host.api.map((c) => (c.path === "/vm" ? c.body.state : c.path === "/snapshot/create" ? c.body.snapshot_type : c.path))
    expect(seq.slice(0, 3)).toEqual(["Paused", "Full", "Resumed"])
    expect(host.commands.some((c) => c === `zfs snapshot default/spunto/vms/${src}-root@${ref} default/spunto/ws/fs1@${ref}`)).toBe(true)
    // To the host's disk, without waiting for it (not into a memory dataset: see SCRATCH).
    const create = host.api.find((c) => c.path === "/snapshot/create")!
    expect(create.body).toMatchObject({ mem_file_path: join(STATE, "scratch", src, ref), sync_snapshot_files: false })
    await until(() => registry().templates[ref]?.state === "ready")
    // The copy's memory: a snapshot of the source's base, cloned.
    expect(host.commands).toContain(`zfs clone default/spunto/mem/${src}@${ref} default/spunto/mem/${ref}`)
    // The source now has a base of its own: its next stop is a Diff.
    expect(registry().vms[src]).toMatchObject({ diffable: true, snapshot: { own: true, loadable: false } })

    host.api.length = 0
    await fc.create({ sandboxId: "fc1", name: "fc1", image: "i", from: ref, bootstrap: "true", env: { SPUNTO_SANDBOX_TOKEN: "sbx_copy" } })
    await until(() => registry().vms["sbx-fc1"].state !== "creating")
    expect(registry().vms["sbx-fc1"].state).toBe("running")
    expect(host.commands).toContain(`zfs clone default/spunto/vms/${src}-root@${ref} default/spunto/vms/sbx-fc1-root`)
    expect(host.commands).toContain(`zfs clone default/spunto/ws/fs1@${ref} default/spunto/ws/fc1`)
    // Its memory: the clone the freeze made of the source's base, renamed — never a copy.
    expect(host.commands).toContain(`zfs rename default/spunto/mem/${ref} default/spunto/mem/sbx-fc1`)
    expect(host.commands.some((c) => c.startsWith("cp ") && c.includes("sbx-fc1"))).toBe(false)
    const load = host.api.find((c) => c.path === "/snapshot/load")!
    expect(load.body.mem_backend.backend_path).toBe(join(STATE, "mem", "sbx-fc1", "mem"))
    // The guest scheduler's clock stays where it was: moved over the pause, a busy box kept its agent waiting for minutes.
    expect(load.body.clock_realtime ?? false).toBe(false)
    expect(readFileSync(join(STATE, "mem", "sbx-fc1", "vmstate"), "utf8")).toBe("x")
    const mmds = host.api.filter((c) => c.path === "/mmds").at(-1)!.body.spunto
    expect(mmds.resume).toBe("reidentify")
    expect(Buffer.from(mmds.env, "base64").toString()).toContain("sbx_copy")
    // One copy, once: the fork's record is gone, its memory is the copy's own.
    expect(registry().templates[ref]).toBeUndefined()
    // Its own base, consumed by the load: its first stop is a Diff merged into it, not a Full.
    expect(registry().vms["sbx-fc1"].snapshot).toMatchObject({ mem: join(STATE, "mem", "sbx-fc1", "mem"), own: true, loadable: false })
    expect(registry().vms["sbx-fc1"].diffable).toBe(true)
    host.api.length = 0
    await fc.pause({ handle: "sbx-fc1" })
    await until(() => registry().vms["sbx-fc1"].state === "stopped")
    expect(host.api.filter((c) => c.path === "/snapshot/create").map((c) => c.body.snapshot_type)).toEqual(["Diff"])
    expect(host.commands.some((c) => c.includes(`edit-memory rebase --memory-path ${join(STATE, "mem", "sbx-fc1", "mem")}`))).toBe(true)
    await fc.start({ handle: "sbx-fc1" })

    // The copy goes: the source's @frk snapshots go with it.
    host.commands.length = 0
    await fc.destroy({ handle: "sbx-fc1" })
    await until(() => !registry().vms["sbx-fc1"])
    expect(host.commands.some((c) => c.startsWith("zfs destroy") && c.includes(`@${ref}`))).toBe(true)
  })

  it("a box with a memory file of its own: a Diff while paused, merged into its base after it runs again", async () => {
    const src = "sbx-fs2"
    const dir = join(STATE, "vms", src)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "mem"), "x")
    const snapshot = { vmstate: join(dir, "vmstate"), mem: join(dir, "mem"), own: true, loadable: false, kernel: KERNEL_ID, at: "t" }
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: { [src]: box(src, 51, { kernel: KERNEL_ID, diffable: true, snapshot }) }, templates: {}, images: {}, builds: {} }))
    _test.restart()
    host.active.add(`spunto-fc-${src}`)
    host.api.length = 0
    host.commands.length = 0
    const { ref, ram } = (await fc.fork({ handle: src })) as { ref: string; ram?: string }
    expect(ram).toBe("Diff")
    await until(() => registry().templates[ref]?.state === "ready")
    const mem = join(STATE, "mem", src, "mem")
    const at = (match: (c: string) => boolean) => host.commands.findIndex(match)
    // A base from before the memory datasets: copied in once, before the pause — never during it.
    const copyIn = at((c) => c === `cp --sparse=always ${join(dir, "mem")} ${mem}`)
    const paused = at((c) => c === "api PATCH /vm Paused")
    const resumed = at((c) => c === "api PATCH /vm Resumed")
    const rebase = at((c) => c === `${join(host.root, "opt/bin/snapshot-editor")} edit-memory rebase --memory-path ${mem} --diff-path ${join(STATE, "scratch", src, ref)}`)
    const snap = at((c) => c === `zfs snapshot default/spunto/mem/${src}@${ref}`)
    const clone = at((c) => c === `zfs clone default/spunto/mem/${src}@${ref} default/spunto/mem/${ref}`)
    expect(copyIn).toBeGreaterThanOrEqual(0)
    expect(paused).toBeGreaterThan(copyIn)
    // The Diff merged once the source runs again, then the copy is the base with the Diff in it.
    expect(rebase).toBeGreaterThan(resumed)
    expect(snap).toBeGreaterThan(rebase)
    expect(clone).toBeGreaterThan(snap)
    expect(existsSync(dir)).toBe(false)
    expect(registry().vms[src].snapshot.mem).toBe(mem)
    expect(registry().templates[ref]).toMatchObject({ mem: join(STATE, "mem", ref, "mem"), vmstate: join(STATE, "mem", ref, "vmstate") })
    // Nothing but the merged base and this instant's device state in the copy's dataset.
    expect(existsSync(join(STATE, "scratch", src, ref))).toBe(false)
    expect(existsSync(join(STATE, "mem", ref, `vmstate.${ref}`))).toBe(false)
    expect(existsSync(join(STATE, "mem", src, `vmstate.${ref}`))).toBe(false)
    await fc.deleteTemplate({ ref })
    expect(registry().templates[ref]).toBeUndefined()
    expect(existsSync(join(STATE, "mem", ref))).toBe(false)
  })

  it("refuses a box that is not running", async () => {
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: { "sbx-fs3": box("sbx-fs3", 52, { state: "stopped" }) }, templates: {}, images: {}, builds: {} }))
    _test.restart()
    await expect(fc.fork({ handle: "sbx-fs3" })).rejects.toThrow(/only a running sandbox can be copied/)
  })

  it("its disks only (RFC 0060): paused for the flush and the snapshot, no RAM written; a box from it boots — and the snapshot outlives its source", async () => {
    const src = "sbx-dk1"
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: { [src]: box(src, 53, { kernel: KERNEL_ID }) }, templates: {}, images: {}, builds: {} }))
    _test.restart()
    host.active.add(`spunto-fc-${src}`)
    host.api.length = 0
    host.commands.length = 0
    const { ref, pauseMs } = await fc.snapshotDisks({ handle: src })
    expect(ref).toMatch(/^dsk-dk1-/)
    expect(pauseMs).toBeGreaterThanOrEqual(0)
    // Paused, flushed, both disks at one instant, resumed: no memory written.
    expect(host.api.map((c) => (c.path === "/vm" ? c.body.state : c.path))).toEqual(["Paused", "Resumed"])
    const flush = host.commands.findIndex((c) => c.startsWith("blockdev --flushbufs"))
    const snap = host.commands.indexOf(`zfs snapshot default/spunto/vms/${src}-root@${ref} default/spunto/ws/dk1@${ref}`)
    expect(flush).toBeGreaterThanOrEqual(0)
    expect(snap).toBeGreaterThan(flush)
    // Its own datasets at once: the source can go.
    expect(host.commands).toContain(`zfs clone default/spunto/vms/${src}-root@${ref} default/spunto/templates/${ref}-root`)
    expect(host.commands).toContain(`zfs clone default/spunto/ws/dk1@${ref} default/spunto/templates/${ref}-ws`)
    expect(registry().templates[ref]).toMatchObject({ kind: "disks", state: "ready" })
    expect(await fc.templateStatus({ ref })).toEqual({ state: "ready", detail: "disks only" })

    host.api.length = 0
    // A new sandbox: no /workspace of its own yet (a rebuild's would be kept).
    host.missing.add("default/spunto/ws/dc1")
    await fc.create({ sandboxId: "dc1", name: "dc1", image: "i", from: ref, bootstrap: "true", env: { SPUNTO_SANDBOX_TOKEN: "sbx_copy" } })
    await until(() => registry().vms["sbx-dc1"].state !== "creating")
    expect(registry().vms["sbx-dc1"].state).toBe("running")
    expect(host.commands).toContain(`zfs clone default/spunto/templates/${ref}-root@ready default/spunto/vms/sbx-dc1-root`)
    expect(host.commands).toContain(`zfs clone default/spunto/templates/${ref}-ws@ready default/spunto/ws/dc1`)
    // Booted: no RAM loaded, its identity from the start — the agent runs postStart for this boot.
    expect(host.api.map((c) => c.path)).toContain("/boot-source")
    expect(host.api.map((c) => c.path)).not.toContain("/snapshot/load")
    expect(registry().templates[ref]).toMatchObject({ kind: "disks", state: "ready" })

    await fc.deleteTemplate({ ref })
    expect(registry().templates[ref]).toBeUndefined()
  })

  it("its disks only: refuses a box that is not running", async () => {
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: { "sbx-dk2": box("sbx-dk2", 54, { state: "stopped" }) }, templates: {}, images: {}, builds: {} }))
    _test.restart()
    await expect(fc.snapshotDisks({ handle: "sbx-dk2" })).rejects.toThrow(/only a running sandbox can be snapshotted/)
  })
})

describe("Firecracker backend — a system disk the size of the box, grown under it when asked", () => {
  const GIB = 1024 ** 3
  const box = (h: string, net: number, extra: Record<string, unknown> = {}) => ({ handle: h, sandboxId: h.slice(4), name: h, size: "xlarge", image: "img:g", net, env: { SPUNTO_SANDBOX_TOKEN: "sbx_x" }, bootstrap: "true", state: "running", kernel: KERNEL_ID, createdAt: "t", ...extra })

  it("reads a size the way zfs does, so SPUNTO_FC_*_SIZE keeps every spelling it took", () => {
    expect(bytesOf("10G")).toBe(10 * GIB)
    expect(bytesOf("10240M")).toBe(10 * GIB)
    expect(bytesOf("40g")).toBe(40 * GIB)
    expect(bytesOf("40GB")).toBe(40 * GIB)
    expect(bytesOf("1.5T")).toBe(1536 * GIB)
    expect(bytesOf("4096")).toBe(4096)
    expect(() => bytesOf("ten gigs")).toThrow(/not a disk size/)
  })

  it("a box from a build gets a system disk for its size (60 GB for an xlarge), not the image's 10 GB", async () => {
    writeFileSync(
      join(STATE, "registry.json"),
      JSON.stringify({ vms: {}, templates: {}, images: {}, builds: { "bld-g1": { ref: "bld-g1", buildId: "g1", image: "img:g", size: "small", net: 70, state: "ready", phase: "ready", pre: "", post: "", createdAt: "t" } } }),
    )
    _test.restart()
    host.commands.length = 0
    await fc.create({ sandboxId: "g1", name: "g1", image: "img:g", size: "xlarge", from: "bld-g1", bootstrap: "true", env: { SPUNTO_SANDBOX_TOKEN: "sbx_x" } })
    await until(() => registry().vms["sbx-g1"].state !== "creating")
    const clone = host.commands.indexOf("zfs clone default/spunto/builds/bld-g1@ready default/spunto/vms/sbx-g1-root")
    const grow = host.commands.indexOf(`zfs set volsize=${60 * 1024 ** 3} default/spunto/vms/sbx-g1-root`)
    const boot = host.commands.findIndex((c) => c.startsWith("systemd-run") && c.includes("--unit=spunto-fc-sbx-g1"))
    expect(clone).toBeGreaterThanOrEqual(0)
    expect(grow).toBeGreaterThan(clone)
    expect(boot).toBeGreaterThan(grow) // grown before the boot: the guest's init sees the whole disk
    await fc.destroy({ handle: "sbx-g1" })
  })

  it("grow: a running box is told (PATCH /drives), a stopped one is not; never a shrink; never past the limit", async () => {
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: { "sbx-g2": box("sbx-g2", 71), "sbx-g3": box("sbx-g3", 72, { state: "stopped" }) }, templates: {}, images: {}, builds: {} }))
    _test.restart()
    host.active.add("spunto-fc-sbx-g2")
    host.api.length = 0
    await fc.grow({ handle: "sbx-g2", disk: "workspace", gb: 30 })
    host.api.length = 0
    const r = await fc.grow({ handle: "sbx-g2", disk: "root", gb: 50 })
    expect(r).toEqual({ disks: { root: 50, workspace: 30 }, changed: true, running: true, resizeInGuest: true })
    expect(host.api.filter((c) => c.method === "PATCH" && c.path.startsWith("/drives/")).map((c) => c.body.drive_id)).toEqual(["root", "ws"])

    host.api.length = 0
    const s = await fc.grow({ handle: "sbx-g3", disk: "root", gb: 50 })
    expect(s).toMatchObject({ disks: { root: 50 }, changed: true, running: false, resizeInGuest: false })
    expect(host.api).toHaveLength(0)

    await expect(fc.grow({ handle: "sbx-g2", disk: "root", gb: 20 })).rejects.toThrow(/only grow/)
    await expect(fc.grow({ handle: "sbx-g2", disk: "root", gb: 9999 })).rejects.toThrow(/between 1 and 200/)
    // The same size again: nothing grows, but the running guest is told again — a grow a previous
    // call made may never have reached it — and the platform grows the filesystems again.
    host.api.length = 0
    expect(await fc.grow({ handle: "sbx-g2", disk: "root", gb: 50 })).toMatchObject({ changed: false, resizeInGuest: true })
    expect(host.api.filter((c) => c.path.startsWith("/drives/"))).toHaveLength(2)

    // The form from before is refused, not ignored; a full pool refuses a grow, not the question of the sizes.
    host.commands.length = 0
    for (const old of [{ rootGb: 80 }, { workspaceGb: 80 }, { rootGb: 80, disk: "root", gb: 80 }]) {
      await expect(fc.grow({ handle: "sbx-g2", ...old } as never)).rejects.toMatchObject({ code: "invalid", message: expect.stringMatching(/are gone.*disk: "root", gb/) })
    }
    host.poolFree = 2 * GIB
    await expect(fc.grow({ handle: "sbx-g2", disk: "root", gb: 80 })).rejects.toThrow(/nearly full/)
    expect(await fc.grow({ handle: "sbx-g2" })).toMatchObject({ disks: { root: 50, workspace: 30 }, changed: false })
    expect(host.commands.some((c) => c.startsWith("zfs set volsize"))).toBe(false)
    host.poolFree = 500 * GIB
  })

  it("no new box on a pool nearly full: a sparse disk would fail the guest's writes with I/O errors", async () => {
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: {}, templates: {}, images: {}, builds: {} }))
    _test.restart()
    host.poolFree = 2 * GIB
    host.missing.add("default/spunto/ws/g4")
    try {
      await expect(fc.create({ sandboxId: "g4", name: "g4", image: "img:g", bootstrap: "true", env: { SPUNTO_SANDBOX_TOKEN: "sbx_x" } })).rejects.toThrow(/pool is nearly full \(2\.0 GB left\)/)
      // Its answer without making anything.
      await expect(fc.checkRoom({ sandboxId: "g4", size: "small" })).rejects.toThrow(/nearly full/)
      host.poolFree = 500 * GIB
      expect(await fc.checkRoom({ sandboxId: "g4", size: "small" })).toEqual({ ok: true })
    } finally {
      host.missing.delete("default/spunto/ws/g4")
    }
    // A /workspace already here (a rollback): only a 1 GB floor, not the reserve.
    host.poolFree = 2 * GIB
    expect(await fc.checkRoom({ sandboxId: "g4", size: "small" })).toEqual({ ok: true })
    host.poolFree = 0.5 * GIB
    await expect(fc.checkRoom({ sandboxId: "g4", size: "small" })).rejects.toThrow(/nearly full/)
    host.poolFree = 500 * GIB
  })

  it("under the pool's share: a new box and a build are refused, a box made again over its disk is not", async () => {
    const { reg } = await import("../src/engine/registry")
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: {}, templates: {}, images: {}, builds: {} }))
    _test.restart()
    const box = (sandboxId: string, extra = {}) => ({ sandboxId, name: sandboxId, image: "img:g", bootstrap: "true", env: { SPUNTO_SANDBOX_TOKEN: "sbx_x" }, ...extra })
    const refused = { code: "invalid", message: "the machine's disk pool is nearly full (20.0 GB left): free space on it first" }
    host.poolUsed = 480 * GIB
    host.poolFree = 20 * GIB // 4 % of 500 GB: under the 5 % (25 GB), well above the fixed 5 GB
    host.missing.add("default/spunto/ws/g5")
    try {
      await expect(fc.create(box("g5"))).rejects.toMatchObject(refused)
      await expect(fc.build({ buildId: "g5", image: "img:g", script: "true", bakeKey: "k" })).rejects.toMatchObject(refused)
      // Refused before anything is made: nothing in the registry.
      expect(Object.keys(reg().vms)).toEqual([])
      expect(Object.keys(reg().builds)).toEqual([])
      // Its /workspace is here (every dataset not in `missing` is).
      expect(await fc.create(box("g6"))).toMatchObject({ handle: "sbx-g6" })
      expect(await fc.create(box("g7", { volumes: [{ name: "data", size: 10, mount: "/data", persist: "keep" }] }))).toMatchObject({ handle: "sbx-g7" })
      // A build already made is given back, whatever the pool has left.
      reg().builds["bld-g8"] = { ref: "bld-g8", state: "ready" } as any
      expect(await fc.build({ buildId: "g8", image: "img:g", script: "true", bakeKey: "k" })).toMatchObject({ ref: "bld-g8" })
      delete reg().builds["bld-g8"]
    } finally {
      host.missing.delete("default/spunto/ws/g5")
      host.poolUsed = 0
      host.poolFree = 500 * GIB
      for (const h of ["sbx-g6", "sbx-g7"]) if (reg().vms[h]) await fc.destroy({ handle: h })
    }
  })
})

describe("Firecracker backend — a loaded RAM learns its disks' size before it runs", () => {
  it("PATCH /drives before PATCH /vm Resumed: the knock comes after, and the init's grow_fs reads the new size", async () => {
    const h = "sbx-rd1"
    const dir = join(STATE, "vms", h)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "vmstate"), "x")
    writeFileSync(join(dir, "mem"), "x")
    const snapshot = { vmstate: join(dir, "vmstate"), mem: join(dir, "mem"), own: true, loadable: true, kernel: KERNEL_ID, at: "t" }
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: { [h]: { handle: h, sandboxId: "rd1", name: "rd1", size: "small", image: "i", net: 80, env: { SPUNTO_SANDBOX_TOKEN: "sbx_x" }, bootstrap: "true", state: "stopped", snapshot, createdAt: "t" } }, templates: {}, images: {}, builds: {} }))
    _test.restart()
    host.api.length = 0
    host.commands.length = 0
    await fc.start({ handle: h })
    const seq = host.api.map((c) => (c.path === "/vm" ? `vm:${c.body.state}` : c.method === "PATCH" ? `patch:${c.path}` : c.path))
    expect(seq.indexOf("patch:/drives/root")).toBeGreaterThan(seq.indexOf("/snapshot/load"))
    expect(seq.indexOf("patch:/drives/ws")).toBeLessThan(seq.indexOf("vm:Resumed"))
    await until(() => host.commands.some((c) => c.includes("busybox nc") && c.includes("47770")))
    // The knock, after the resume.
    expect(host.commands.findIndex((c) => c.includes("47770"))).toBeGreaterThanOrEqual(0)
  })
})

describe("Firecracker backend — memory (RFC 0039 § 15)", () => {
  const GIB = 1024 ** 3
  const vm = (h: string, net: number, size = "xlarge") => ({ handle: h, sandboxId: h.slice(4), name: h, size, image: "i", net, env: { SPUNTO_SANDBOX_TOKEN: "sbx_x" }, bootstrap: "true", state: "stopped", createdAt: "t" })

  it("boots with a balloon that reports free pages, and records how its unit ends", async () => {
    const h = "sbx-m1"
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: { [h]: vm(h, 20) }, templates: {}, images: {} }))
    _test.restart()
    host.api.length = 0
    host.commands.length = 0
    await fc.start({ handle: h })
    const paths = host.api.map((c) => c.body?.action_type ?? c.path)
    expect(host.api.find((c) => c.path === "/balloon")?.body).toMatchObject({ amount_mib: 0, free_page_reporting: true })
    expect(paths.indexOf("/balloon")).toBeLessThan(paths.indexOf("InstanceStart"))
    expect(host.api.find((c) => c.path === "/boot-source")!.body.boot_args).not.toContain("init_on_free")
    const spawn = host.commands.find((c) => c.startsWith("systemd-run") && c.includes(`--unit=spunto-fc-${h}`))!
    expect(spawn).toContain(`ExecStopPost=${STATE}/exited.sh ${process.env.SPUNTO_FC_RUN}/${h}.exit`)
    expect(readFileSync(join(STATE, "exited.sh"), "utf8")).toContain("$SERVICE_RESULT")
  })

  it("keeps the init's empty line about vdb out of the journal, where systemd knows how to (253)", async () => {
    const { forgetSystemdVersion } = await import("../src/engine/vmm")
    const h = "sbx-lf"
    try {
      for (const [version, filtered] of [[255, true], [253, true], [252, false]] as const) {
        host.systemd = version
        forgetSystemdVersion()
        writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: { [h]: vm(h, 22) }, templates: {}, images: {} }))
        _test.restart()
        host.commands.length = 0
        host.active.delete(`spunto-fc-${h}`)
        await fc.start({ handle: h })
        const spawn = host.commands.find((c) => c.startsWith("systemd-run") && c.includes(`--unit=spunto-fc-${h}`))!
        expect(spawn.includes("-p LogFilterPatterns=~can't open /sys/class/block/vdb/size: no such file")).toBe(filtered)
      }
    } finally {
      host.systemd = 255
      forgetSystemdVersion()
    }
  })

  it("a manual kill -9 is an error without a reason; a stop, a pause or a destroy asked for never says oom_killed, even when systemd ends the VMM by SIGKILL", async () => {
    const run = process.env.SPUNTO_FC_RUN!
    const stillStopped = async (h: string) => {
      const d = await fc.describe({ handle: h })
      expect(d.reason).toBeUndefined()
      expect(d.reasonAt).toBeUndefined()
      expect(d.state).not.toBe("error")
      expect(registry().vms[h]?.died).toBeUndefined()
      return d
    }
    // What ExecStopPost writes while systemd ends a unit the daemon stops: SIGKILL after the stop's timeout.
    const killedOnStop = (h: string, line: string) => {
      host.onCommand = (c) => {
        if (c.startsWith("systemctl stop") && c.includes(h)) writeFileSync(join(run, `${h}.exit`), line)
      }
    }
    const boot = async (h: string, net: number) => {
      writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: { [h]: vm(h, net, "nano") }, templates: {}, images: {}, builds: {} }))
      _test.restart()
      await fc.start({ handle: h })
    }
    try {
      // 0. kill -9 by hand: still an error with its exit, no reason.
      await boot("sbx-k0", 30)
      host.active.delete("spunto-fc-sbx-k0")
      writeFileSync(join(run, "sbx-k0.exit"), "signal killed KILL 0\n")
      expect(await fc.describe({ handle: "sbx-k0" })).toMatchObject({ state: "error", exit: "signal" })
      expect((await fc.describe({ handle: "sbx-k0" })).reason).toBeUndefined()

      for (const line of ["timeout killed KILL 0\n", "signal killed KILL 0\n", "exit-code exited 137 0\n", "oom-kill killed KILL 1\n"]) {
        // 1. stop
        await boot("sbx-k1", 31)
        killedOnStop("sbx-k1", line)
        await fc.stop({ handle: "sbx-k1" })
        await until(() => registry().vms["sbx-k1"].state === "stopped")
        host.onCommand = null
        expect(existsSync(join(run, "sbx-k1.exit"))).toBe(false)
        expect(await stillStopped("sbx-k1")).toMatchObject({ state: "stopped" })
        // then a start: no stale record turns the next end into an error
        await fc.start({ handle: "sbx-k1" })
        const d = await fc.describe({ handle: "sbx-k1" })
        expect(d.state).toBe("running")
        expect(d.reason).toBeUndefined()
        // 2. pause (its VMM ended by SIGKILL while the RAM is written, or its fallback clean shutdown)
        await boot("sbx-k2", 32)
        killedOnStop("sbx-k2", line)
        await fc.pause({ handle: "sbx-k2" })
        await until(() => registry().vms["sbx-k2"].state === "stopped")
        host.onCommand = null
        expect(existsSync(join(run, "sbx-k2.exit"))).toBe(false)
        await stillStopped("sbx-k2")
        // 3. destroy of a running box
        await boot("sbx-k3", 33)
        killedOnStop("sbx-k3", line)
        await fc.destroy({ handle: "sbx-k3" })
        await until(() => !registry().vms["sbx-k3"])
        host.onCommand = null
        expect(await fc.describe({ handle: "sbx-k3" })).toMatchObject({ state: "missing" })
      }
    } finally {
      host.onCommand = null
    }
  })

  it("a box waits for its disk before it reaches the limit that kills, with room for its RAM and page tables", () => {
    expect(memoryLimits(2048)).toEqual(["MemoryHigh=2176M", "MemoryMax=2304M"])
    expect(memoryLimits(8192)).toEqual(["MemoryHigh=8320M", "MemoryMax=8448M"])
    expect(memoryLimits(32768)).toEqual(["MemoryHigh=32992M", "MemoryMax=33120M"])
  })

  it("a box the OOM killer took is an error that says so — and a start brings it back", async () => {
    const h = "sbx-m2"
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: { [h]: vm(h, 21) }, templates: {}, images: {} }))
    _test.restart()
    await fc.start({ handle: h })
    expect((await fc.describe({ handle: h })).state).toBe("running")

    // What systemd's ExecStopPost writes when the kernel kills the VMM.
    writeFileSync(join(process.env.SPUNTO_FC_RUN!, `${h}.exit`), "oom-kill killed KILL 1 0\n")
    host.active.delete(`spunto-fc-${h}`)
    const d = await fc.describe({ handle: h })
    expect(d).toMatchObject({ state: "error", exit: "oom-kill", reason: "oom_killed" })
    expect(d.reasonAt).toMatch(/^\d{4}-\d\d-\d\dT/)
    expect(d.detail).toMatch(/lack of memory.*vms\.slice/)

    // Settled in the registry: no more `running`, so no more counted by the admission — the record
    // kept, so the error stays after a restart of the daemon (test-2, 2026-10-20: 8 GiB held for 30 h).
    expect(registry().vms[h]).toMatchObject({ state: "stopped", died: { result: "oom-kill" } })
    _test.restart()
    await ensureHost()
    expect(await fc.describe({ handle: h })).toMatchObject({ state: "error", exit: "oom-kill" })

    // Another end on its own: an error too, its result in it. A clean one: just stopped.
    writeFileSync(join(process.env.SPUNTO_FC_RUN!, `${h}.exit`), "signal killed SEGV\n")
    expect(deathOf(h)?.detail).toMatch(/ended on its own \(signal, killed SEGV\)/)
    expect(deathOf(h)?.reason).toBeUndefined()
    // A SIGKILL alone (kill -9 by hand) is no proof of an OOM: an error as before, without a reason.
    writeFileSync(join(process.env.SPUNTO_FC_RUN!, `${h}.exit`), "signal killed KILL 0\n")
    expect(deathOf(h)).toMatchObject({ result: "signal" })
    expect(deathOf(h)?.reason).toBeUndefined()
    writeFileSync(join(process.env.SPUNTO_FC_RUN!, `${h}.exit`), "exit-code exited 137\n")
    expect(deathOf(h)?.reason).toBeUndefined()
    // systemd missed it, the unit cgroup's counter did not (fourth field)
    writeFileSync(join(process.env.SPUNTO_FC_RUN!, `${h}.exit`), "signal killed KILL 1\n")
    expect(deathOf(h)?.reason).toBe("oom_killed")
    // Its own limit, not the slice's (fifth field: the unit cgroup's `oom`): the message does not accuse the slice.
    writeFileSync(join(process.env.SPUNTO_FC_RUN!, `${h}.exit`), "oom-kill killed KILL 1 1\n")
    expect(deathOf(h)).toMatchObject({ reason: "oom_killed", detail: expect.stringMatching(/lack of memory.*its own limit/) })
    expect(deathOf(h)?.detail).not.toMatch(/vms\.slice/)
    // Not known (an older daemon's record, a counter that could not be read): neither is accused.
    for (const line of ["oom-kill killed KILL 1\n", "oom-kill killed KILL 1 -\n"]) {
      writeFileSync(join(process.env.SPUNTO_FC_RUN!, `${h}.exit`), line)
      expect(deathOf(h)?.detail).toMatch(/lack of memory/)
      expect(deathOf(h)?.detail).not.toMatch(/vms\.slice|its own limit/)
    }
    writeFileSync(join(process.env.SPUNTO_FC_RUN!, `${h}.exit`), "success exited 0\n")
    expect(deathOf(h)).toBeUndefined()

    writeFileSync(join(process.env.SPUNTO_FC_RUN!, `${h}.exit`), "oom-kill killed KILL\n")
    await fc.start({ handle: h })
    expect(registry().vms[h].died).toBeUndefined()
    expect(existsSync(join(process.env.SPUNTO_FC_RUN!, `${h}.exit`))).toBe(false)
    expect((await fc.describe({ handle: h })).state).toBe("running")
    // A stop on purpose leaves no record behind.
    await fc.pause({ handle: h })
    await until(() => registry().vms[h].state === "stopped")
    expect(existsSync(join(process.env.SPUNTO_FC_RUN!, `${h}.exit`))).toBe(false)
  })

  it("refuses a create, a start and a build the slice has no room for — as `capacity`, nothing made", async () => {
    const h = "sbx-m3"
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: { [h]: vm(h, 22) }, templates: {}, images: {} }))
    _test.restart()
    // 16 GB slice, 15 GB touched by the boxes already: 1 GB left, an xlarge needs 2.
    host.slice = { max: 16 * GIB, current: 15 * GIB }
    host.commands.length = 0
    await expect(fc.create({ sandboxId: "m4", name: "m4", image: "img:1", size: "xlarge", bootstrap: "true", env: { SPUNTO_SANDBOX_TOKEN: "sbx_x" } })).rejects.toMatchObject({
      code: "capacity",
      message: expect.stringMatching(/not enough memory.*xlarge.*1\.0 GB free.*vms\.slice: 15\.0 of 16\.0 GB used.*2\.0 GB needed/),
    })
    expect(registry().vms["sbx-m4"]).toBeUndefined()
    await expect(fc.start({ handle: h })).rejects.toMatchObject({ code: "capacity" })
    expect(registry().vms[h].state).toBe("stopped")
    await expect(fc.build({ buildId: "m5", image: "img:1", script: "true", bakeKey: "k", size: "xlarge" })).rejects.toMatchObject({ code: "capacity" })
    expect(registry().builds?.["bld-m5"]).toBeUndefined()
    expect(host.commands.some((c) => c.startsWith("systemd-run"))).toBe(false)

    // A small one fits in what is left (1 GiB); droppable page cache counts as free.
    writeFileSync(join(host.root, "cgroup/vms.slice/memory.stat"), `anon 0\ninactive_file ${2 * GIB}\n`)
    await fc.start({ handle: h })
    expect(registry().vms[h].state).toBe("running")

    // The machine itself short (its containers): refused even with the slice empty.
    host.slice = { max: 16 * GIB, current: 0 }
    writeFileSync(join(host.root, "meminfo"), "MemAvailable:    524288 kB\n")
    await expect(fc.create({ sandboxId: "m6", name: "m6", image: "img:1", size: "large", bootstrap: "true", env: { SPUNTO_SANDBOX_TOKEN: "sbx_x" } })).rejects.toMatchObject({ code: "capacity" })
  })
})

describe("Firecracker backend — only the pages a box wrote (RFC 0039 § 15)", () => {
  const box = (h: string, net: number, extra: Record<string, unknown> = {}) => ({
    handle: h, sandboxId: h.slice(4), name: h, size: "xlarge", image: "i", net, env: { SPUNTO_SANDBOX_TOKEN: "sbx_x" }, bootstrap: "true", state: "running", kernel: KERNEL_ID, createdAt: "t", ...extra,
  })
  const types = () => host.api.filter((c) => c.path === "/snapshot/create").map((c) => c.body.snapshot_type)

  it("a box booted from its disk: its first fork writes a Diff — all of its memory, sparse — and its next stop a Diff over that", async () => {
    const src = "sbx-pb1"
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: { [src]: box(src, 60, { sinceBoot: true }) }, templates: {}, images: {}, builds: {} }))
    _test.restart()
    host.active.add(`spunto-fc-${src}`)
    host.api.length = 0
    host.commands.length = 0
    // As long as the box's RAM before it is copied in: a Diff may stop at its last page.
    let lengthCopied = 0
    host.onCommand = (c) => {
      const from = /^cp --sparse=always (\S+\/scratch\/\S+) /.exec(c)?.[1]
      if (from) lengthCopied = statSync(from).size
    }
    const { ref, ram } = (await fc.fork({ handle: src, model: true })) as { ref: string; ram?: string }
    expect(ram).toBe("Boot")
    expect(types()).toEqual(["Diff"])
    const create = host.api.find((c) => c.path === "/snapshot/create")!
    const written = join(STATE, "scratch", src, ref)
    expect(create.body.mem_file_path).toBe(written)
    await until(() => registry().templates[ref]?.state === "ready")
    host.onCommand = null
    // Nothing to merge into: the file is the memory — the box's base, and the model's by a clone
    // of it, `@ready` for the boxes that will come from it.
    expect(host.commands.some((c) => c.includes("snapshot-editor"))).toBe(false)
    expect(host.commands).toContain(`cp --sparse=always ${written} ${join(STATE, "mem", src, "mem.new")}`)
    expect(lengthCopied).toBe(16384 * 1024 ** 2)
    expect(existsSync(written)).toBe(false)
    expect(existsSync(join(STATE, "mem", ref, "mem"))).toBe(true)
    expect(host.commands).toContain(`zfs snapshot default/spunto/mem/${ref}@ready`)
    expect(registry().vms[src]).toMatchObject({ diffable: true, sinceBoot: false, snapshot: { own: true } })

    host.api.length = 0
    await fc.pause({ handle: src })
    await until(() => registry().vms[src].state === "stopped")
    expect(types()).toEqual(["Diff"])
    expect(host.commands.some((c) => c.includes("snapshot-editor edit-memory rebase") && c.includes(`--memory-path ${join(STATE, "mem", src, "mem")}`))).toBe(true)
    // On disk before it is called loadable.
    expect(host.commands).toContain("zpool sync default")
  })

  it("a box loaded from a member's model: a stop clones the model's memory before the pause, and merges its Diff into the clone", async () => {
    const h = "sbx-pb2"
    mkdirSync(join(STATE, "mem", "usr-x"), { recursive: true })
    writeFileSync(join(STATE, "mem", "usr-x", "mem"), "model")
    mkdirSync(join(host.root, "mem-snapshots"), { recursive: true })
    const { cpSync } = await import("node:fs")
    cpSync(join(STATE, "mem", "usr-x"), join(host.root, "mem-snapshots", "default_spunto_mem_usr-x@ready"), { recursive: true })
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: { [h]: box(h, 61, { diffable: false, base: join(STATE, "mem", "usr-x", "mem") }) }, templates: {}, images: {}, builds: {} }))
    _test.restart()
    host.active.add(`spunto-fc-${h}`)
    host.api.length = 0
    host.commands.length = 0
    await fc.pause({ handle: h })
    await until(() => registry().vms[h].state === "stopped")
    const mem = join(STATE, "mem", h, "mem")
    expect(types()).toEqual(["Diff"])
    const clone = host.commands.indexOf(`zfs clone default/spunto/mem/usr-x@ready default/spunto/mem/${h}`)
    const paused = host.commands.indexOf("api PATCH /vm Paused")
    const rebase = host.commands.findIndex((c) => c.includes(`snapshot-editor edit-memory rebase --memory-path ${mem} --diff-path ${join(STATE, "scratch", h, "stop")}`))
    expect(clone).toBeGreaterThanOrEqual(0)
    expect(paused).toBeGreaterThan(clone)
    expect(rebase).toBeGreaterThan(paused)
    expect(host.commands.some((c) => c.startsWith("cp "))).toBe(false)
    expect(readFileSync(mem, "utf8")).toBe("model")
    expect(registry().vms[h].base).toBeUndefined()
    expect(registry().vms[h].snapshot).toMatchObject({ mem, own: true, loadable: true })
  })

  it("a box loaded from a model whose memory is still a file from before the datasets: copied in, once, before the pause", async () => {
    const h = "sbx-pb5"
    const model = join(STATE, "templates", "usr-old", "mem")
    mkdirSync(join(STATE, "templates", "usr-old"), { recursive: true })
    writeFileSync(model, "model")
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: { [h]: box(h, 64, { diffable: false, base: model }) }, templates: {}, images: {}, builds: {} }))
    _test.restart()
    host.active.add(`spunto-fc-${h}`)
    host.commands.length = 0
    host.api.length = 0
    await fc.pause({ handle: h })
    await until(() => registry().vms[h].state === "stopped")
    const mem = join(STATE, "mem", h, "mem")
    expect(types()).toEqual(["Diff"])
    expect(host.commands.indexOf(`cp --sparse=always ${model} ${mem}`)).toBeLessThan(host.commands.indexOf("api PATCH /vm Paused"))
    expect(registry().vms[h].snapshot).toMatchObject({ mem, loadable: true })
  })

  it("a model's file gone (deleted meanwhile): a Full, as before", async () => {
    const h = "sbx-pb3"
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: { [h]: box(h, 62, { diffable: false, base: join(STATE, "templates", "gone", "mem") }) }, templates: {}, images: {}, builds: {} }))
    _test.restart()
    host.active.add(`spunto-fc-${h}`)
    host.api.length = 0
    await fc.pause({ handle: h })
    await until(() => registry().vms[h].state === "stopped")
    expect(types()).toEqual(["Full"])
  })

  it("a cold boot marks the box, a load of its own RAM does not", async () => {
    const h = "sbx-pb4"
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: { [h]: box(h, 63, { state: "stopped" }) }, templates: {}, images: {}, builds: {} }))
    _test.restart()
    await fc.start({ handle: h })
    expect(registry().vms[h]).toMatchObject({ sinceBoot: true })
    await fc.pause({ handle: h })
    await until(() => registry().vms[h].state === "stopped")
    await fc.start({ handle: h })
    expect(host.api.filter((c) => c.path === "/snapshot/load").at(-1)!.body.mem_backend.backend_path).toBe(join(STATE, "mem", h, "mem"))
    expect(registry().vms[h]).toMatchObject({ sinceBoot: false, diffable: true })
  })
})

describe("Firecracker backend — a write that fails half-way never leaves a Diff over a wrong base (PR #448 review)", () => {
  const box = (h: string, net: number, extra: Record<string, unknown> = {}) => ({
    handle: h, sandboxId: h.slice(4), name: h, size: "small", image: "i", net, env: { SPUNTO_SANDBOX_TOKEN: "sbx_x" }, bootstrap: "true", state: "running", kernel: KERNEL_ID, createdAt: "t", ...extra,
  })
  const types = () => host.api.filter((c) => c.path === "/snapshot/create").map((c) => c.body.snapshot_type)

  it("a freeze since the boot whose disk snapshot fails: the next stop is a Full, not a Diff missing the pages before", async () => {
    const h = "sbx-rv1"
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: { [h]: box(h, 80, { sinceBoot: true }) }, templates: {}, images: {}, builds: {} }))
    _test.restart()
    host.active.add(`spunto-fc-${h}`)
    host.failing = /^zfs snapshot /
    host.api.length = 0
    await expect(fc.fork({ handle: h, model: true })).rejects.toThrow(/could not be frozen/)
    // The RAM was written (the dirty log started over), the rest failed.
    expect(types()).toEqual(["Diff"])
    expect(registry().vms[h]).toMatchObject({ sinceBoot: false, diffable: false })
    host.failing = null
    host.api.length = 0
    await fc.pause({ handle: h })
    await until(() => registry().vms[h].state === "stopped")
    expect(types()).toEqual(["Full"])
  })

  it("a freeze over its own base whose merge fails: the next write is a Full", async () => {
    const h = "sbx-rv2"
    const dir = join(STATE, "vms", h)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "mem"), "base")
    const snapshot = { vmstate: join(dir, "vmstate"), mem: join(dir, "mem"), own: true, loadable: false, kernel: KERNEL_ID, at: "t" }
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: { [h]: box(h, 81, { diffable: true, snapshot }) }, templates: {}, images: {}, builds: {} }))
    _test.restart()
    host.active.add(`spunto-fc-${h}`)
    host.failing = /snapshot-editor edit-memory rebase/
    host.api.length = 0
    const { ref } = await fc.fork({ handle: h, model: true })
    await until(() => registry().templates[ref]?.state === "error")
    expect(types()).toEqual(["Diff"])
    expect(registry().vms[h].diffable).toBe(false)
    host.failing = null
    host.api.length = 0
    await fc.pause({ handle: h })
    await until(() => registry().vms[h].state === "stopped")
    expect(types()).toEqual(["Full"])
  })

  it("a model deleted while a box from it stops: its clone, made before the pause, holds the model's memory", async () => {
    const h = "sbx-rv3"
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: { [h]: box(h, 82, { base: join(STATE, "mem", "usr-rv", "mem") }) }, templates: { "usr-rv": { ref: "usr-rv", handle: "sbx-gone", size: "small", kind: "user", state: "ready", vmstate: join(STATE, "mem", "usr-rv", "vmstate"), mem: join(STATE, "mem", "usr-rv", "mem"), createdAt: "t" } }, images: {}, builds: {} }))
    _test.restart()
    host.active.add(`spunto-fc-${h}`)
    await ensureHost()
    mkdirSync(join(STATE, "mem", "usr-rv"), { recursive: true })
    writeFileSync(join(STATE, "mem", "usr-rv", "mem"), "model")
    const { cpSync } = await import("node:fs")
    cpSync(join(STATE, "mem", "usr-rv"), join(host.root, "mem-snapshots", "default_spunto_mem_usr-rv@ready"), { recursive: true })
    // The sweep deletes the model while the box is paused.
    host.onSnapshot = () => void fc.deleteTemplate({ ref: "usr-rv" })
    host.api.length = 0
    await fc.pause({ handle: h })
    await until(() => registry().vms[h].state === "stopped")
    expect(types()).toEqual(["Diff"])
    expect(readFileSync(join(STATE, "mem", h, "mem"), "utf8")).toBe("model")
    expect(registry().vms[h].snapshot).toMatchObject({ loadable: true })
    await until(() => !registry().templates["usr-rv"])
    expect(existsSync(join(STATE, "mem", "usr-rv"))).toBe(false)
    // Gone before the stop: a Full.
    const h2 = "sbx-rv4"
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: { [h2]: box(h2, 83, { base: join(STATE, "mem", "usr-rv", "mem") }) }, templates: {}, images: {}, builds: {} }))
    _test.restart()
    host.active.add(`spunto-fc-${h2}`)
    host.onSnapshot = null
    host.api.length = 0
    await fc.pause({ handle: h2 })
    await until(() => registry().vms[h2].state === "stopped")
    expect(types()).toEqual(["Full"])
  })
})

describe("Firecracker backend — memory files in ZFS (RFC 0039 § 17)", () => {
  const box = (h: string, net: number, extra: Record<string, unknown> = {}) => ({
    handle: h, sandboxId: h.slice(4), name: h, size: "small", image: "i", net, env: { SPUNTO_SANDBOX_TOKEN: "sbx_x" }, bootstrap: "true", kernel: KERNEL_ID, createdAt: "t", ...extra,
  })

  it("a template a running box still maps cannot be destroyed: it waits in the graveyard, and goes at a sweep once it is free", async () => {
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: {}, templates: { "usr-g": { ref: "usr-g", handle: "sbx-x", size: "small", kind: "user", state: "ready", vmstate: join(STATE, "mem", "usr-g", "vmstate"), mem: join(STATE, "mem", "usr-g", "mem"), createdAt: "t" } }, images: {}, builds: {} }))
    _test.restart()
    await ensureHost()
    mkdirSync(join(STATE, "mem", "usr-g"), { recursive: true })
    host.busy.add("default/spunto/mem/usr-g")
    await fc.deleteTemplate({ ref: "usr-g" })
    expect(registry().templates["usr-g"]).toBeUndefined()
    expect(registry().memGraveyard).toEqual(["usr-g"])
    expect(existsSync(join(STATE, "mem", "usr-g"))).toBe(true)
    // Still mapped at the next sweep, then free.
    await _test.sweepMem()
    expect(registry().memGraveyard).toEqual(["usr-g"])
    host.busy.clear()
    await _test.sweepMem()
    expect(registry().memGraveyard).toEqual([])
    expect(existsSync(join(STATE, "mem", "usr-g"))).toBe(false)
  }, 20_000)

  it("old memory files move in at a start of the daemon: templates, then boxes — paths switched, a saved RAM still loadable", async () => {
    const tplDir = join(STATE, "templates", "usr-m")
    const boxDir = join(STATE, "vms", "sbx-m1")
    for (const d of [tplDir, boxDir]) {
      mkdirSync(d, { recursive: true })
      writeFileSync(join(d, "mem"), `mem of ${d}`)
      writeFileSync(join(d, "vmstate"), `vmstate of ${d}`)
    }
    const snapshot = { vmstate: join(boxDir, "vmstate"), mem: join(boxDir, "mem"), own: true, loadable: true, kernel: KERNEL_ID, at: "t" }
    writeFileSync(
      join(STATE, "registry.json"),
      JSON.stringify({
        vms: { "sbx-m1": box("sbx-m1", 90, { state: "stopped", snapshot }), "sbx-m2": box("sbx-m2", 91, { state: "running", base: join(tplDir, "mem") }) },
        templates: { "usr-m": { ref: "usr-m", handle: "sbx-y", size: "small", kind: "user", state: "ready", vmstate: join(tplDir, "vmstate"), mem: join(tplDir, "mem"), kernel: KERNEL_ID, createdAt: "t" } },
        images: {},
        builds: {},
      }),
    )
    _test.restart()
    await ensureHost()
    await _test.migrateLegacyMemory()
    const r = registry()
    expect(r.templates["usr-m"]).toMatchObject({ mem: join(STATE, "mem", "usr-m", "mem"), vmstate: join(STATE, "mem", "usr-m", "vmstate") })
    expect(host.commands).toContain("zfs snapshot default/spunto/mem/usr-m@ready")
    expect(r.vms["sbx-m2"].base).toBe(join(STATE, "mem", "usr-m", "mem"))
    expect(r.vms["sbx-m1"].snapshot).toMatchObject({ mem: join(STATE, "mem", "sbx-m1", "mem"), vmstate: join(STATE, "mem", "sbx-m1", "vmstate"), loadable: true })
    expect(host.commands).toContain(`cp ${join(boxDir, "vmstate")} ${join(STATE, "mem", "sbx-m1-moving", "vmstate")}`)
    expect(existsSync(tplDir)).toBe(false)
    expect(existsSync(boxDir)).toBe(false)
    // Copied aside, then renamed in under the box's lock.
    expect(host.commands).toContain("zfs rename default/spunto/mem/sbx-m1-moving default/spunto/mem/sbx-m1")
    // And the start loads it from there.
    host.api.length = 0
    await fc.start({ handle: "sbx-m1" })
    expect(host.api.find((c) => c.path === "/snapshot/load")!.body.mem_backend.backend_path).toBe(join(STATE, "mem", "sbx-m1", "mem"))
  })

  it("a file the pool has no room for stays where it is, and still loads", async () => {
    const boxDir = join(STATE, "vms", "sbx-m3")
    mkdirSync(boxDir, { recursive: true })
    writeFileSync(join(boxDir, "mem"), Buffer.alloc(64 * 1024, 1))
    writeFileSync(join(boxDir, "vmstate"), "x")
    const snapshot = { vmstate: join(boxDir, "vmstate"), mem: join(boxDir, "mem"), own: true, loadable: true, kernel: KERNEL_ID, at: "t" }
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: { "sbx-m3": box("sbx-m3", 92, { state: "stopped", snapshot }) }, templates: {}, images: {}, builds: {} }))
    _test.restart()
    await ensureHost()
    host.poolFree = 1024 ** 3
    await _test.migrateLegacyMemory()
    host.poolFree = 500 * 1024 ** 3
    expect(registry().vms["sbx-m3"].snapshot.mem).toBe(join(boxDir, "mem"))
    host.api.length = 0
    await fc.start({ handle: "sbx-m3" })
    expect(host.api.find((c) => c.path === "/snapshot/load")!.body.mem_backend.backend_path).toBe(join(boxDir, "mem"))
  })

  it("a restart sets only the properties that differ: re-setting the mountpoint would remount, and fail, under a running box", async () => {
    host.memProps = `mountpoint\t${join(STATE, "mem")}\ncompression\tlz4\nrecordsize\t128K\natime\toff\nsync\tdisabled\n`
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: {}, templates: {}, images: {}, builds: {} }))
    _test.restart()
    host.commands.length = 0
    await ensureHost()
    host.memProps = ""
    expect(host.commands.filter((c) => c.startsWith("zfs set") && c.endsWith(" default/spunto/mem"))).toEqual(["zfs set recordsize=64K default/spunto/mem"])
    // And a VMM's namespace lets go of the memory datasets: they stay destroyable while it runs.
    expect(readFileSync(join(STATE, "launch.sh"), "utf8")).toContain(`umount -R -l ${join(STATE, "mem")}`)
  })

  it("a box with many copies: one promote, of the newest snapshot's clone, before it is destroyed", async () => {
    const h = "sbx-pm1"
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: { [h]: box(h, 93, { state: "stopped" }) }, templates: {}, images: {}, builds: {} }))
    _test.restart()
    mkdirSync(join(STATE, "mem", h), { recursive: true })
    host.snapClones.set("default/spunto/mem/sbx-pm1", ["default/spunto/mem/sbx-c1", "-", "default/spunto/mem/sbx-c2,default/spunto/mem/sbx-c3", "default/spunto/mem/sbx-c4", "-"].join("\n"))
    host.commands.length = 0
    host.onCommand = (c) => c.startsWith("zfs promote") && host.snapClones.delete("default/spunto/mem/sbx-pm1")
    await fc.destroy({ handle: h })
    await until(() => !registry().vms[h])
    host.onCommand = null
    expect(host.commands.filter((c) => c.startsWith("zfs promote"))).toEqual(["zfs promote default/spunto/mem/sbx-c4"])
    expect(existsSync(join(STATE, "mem", h))).toBe(false)
  })

  it("a box whose snapshot has a clone with a snapshot of the same name: its own renamed, then promoted, then destroyed", async () => {
    const h = "sbx-pc1"
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: { [h]: box(h, 94, { state: "stopped" }) }, templates: {}, images: {}, builds: {} }))
    _test.restart()
    const root = `default/spunto/vms/${h}-root`
    const tpl = "default/spunto/templates/usr-pc1-root"
    host.snapClones.set(root, ["-", tpl].join("\n"))
    host.snapNames.set(root, [`${root}@ready`, `${root}@usr-pc1`].join("\n"))
    host.snapNames.set(tpl, `${tpl}@ready`)
    host.commands.length = 0
    host.onCommand = (c) => c.startsWith("zfs promote") && host.snapClones.delete(root)
    await fc.destroy({ handle: h })
    await until(() => !registry().vms[h])
    host.onCommand = null
    const zfs = host.commands.filter((c) => c.startsWith("zfs rename") || c.startsWith("zfs promote"))
    expect(zfs).toEqual([`zfs rename ${root}@ready ${root}@ready-of-${h}-root`, `zfs promote ${tpl}`])
  })

  it("a copy under another kernel boots its disks: the source's RAM is not left loadable over them", async () => {
    const src = "sbx-fk1"
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: { [src]: box(src, 94, { state: "running", kernel: "an-old-kernel", sinceBoot: true }) }, templates: {}, images: {}, builds: {} }))
    _test.restart()
    host.active.add(`spunto-fc-${src}`)
    const { ref } = await fc.fork({ handle: src })
    await until(() => registry().templates[ref]?.state === "ready")
    await fc.create({ sandboxId: "fk2", name: "fk2", image: "i", from: ref, bootstrap: "true", env: { SPUNTO_SANDBOX_TOKEN: "sbx_copy" } })
    await until(() => registry().vms["sbx-fk2"].state !== "creating")
    expect(registry().vms["sbx-fk2"]).toMatchObject({ state: "running", sinceBoot: true })
    expect(registry().vms["sbx-fk2"].snapshot).toBeUndefined()
  })

  it("a fork deleted while its memory is being made: what the freeze made goes too", async () => {
    const src = "sbx-fd1"
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: { [src]: box(src, 95, { state: "running", sinceBoot: true }) }, templates: {}, images: {}, builds: {} }))
    _test.restart()
    host.active.add(`spunto-fc-${src}`)
    let ref = ""
    host.onSnapshot = () => {
      ref = Object.keys(registry().templates)[0]!
      void fc.deleteTemplate({ ref })
    }
    host.commands.length = 0
    await fc.fork({ handle: src }).catch(() => {})
    host.onSnapshot = null
    await until(() => host.commands.includes(`zfs destroy -r default/spunto/mem/${ref}`) && host.commands.includes(`zfs destroy default/spunto/mem/${src}@${ref}`))
    expect(existsSync(join(STATE, "mem", ref))).toBe(false)
    expect(registry().templates[ref]).toBeUndefined()
  })
})

describe("Firecracker backend — admission under load (PR #448 review)", () => {
  const GIB = 1024 ** 3

  it("six creates at once do not all pass on the same free memory", async () => {
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: {}, templates: {}, images: {}, builds: {} }))
    _test.restart()
    // 8 GB free, an xlarge needs 2: four fit, the two others are refused. (The announced sizes
    // would refuse the second: off, this is the room's own hold.)
    host.slice = { max: 8 * GIB, current: 0 }
    process.env.SPUNTO_FC_OVERCOMMIT = "0"
    const results = await Promise.allSettled(
      [1, 2, 3, 4, 5, 6].map((i) => fc.create({ sandboxId: `ad${i}`, name: `ad${i}`, image: "img:1", size: "xlarge", bootstrap: "true", env: { SPUNTO_SANDBOX_TOKEN: "sbx_x" } })),
    ).finally(() => delete process.env.SPUNTO_FC_OVERCOMMIT)
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(4)
    const refused = results.filter((r): r is PromiseRejectedResult => r.status === "rejected")
    expect(refused).toHaveLength(2)
    expect(refused[0]!.reason).toMatchObject({ code: "capacity", message: expect.stringMatching(/8\.0 GB held for boxes starting/) })
  })

  it("refuses a box the running ones' announced sizes leave no room for, though the slice is not full yet (§ 18)", async () => {
    // Canada on 2026-10-11: a 16 GB slice, an xlarge and a default running but light (2 GB touched).
    // A large fits in the room left now — and the setup it runs would fill it, the kernel killing one.
    const running = (h: string, net: number, size: string) => ({ handle: h, sandboxId: h.slice(4), name: h, size, image: "i", net, env: { SPUNTO_SANDBOX_TOKEN: "sbx_x" }, bootstrap: "true", state: "running", createdAt: "t" })
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: { "sbx-oc1": running("sbx-oc1", 101, "xlarge"), "sbx-oc2": running("sbx-oc2", 102, "default") }, templates: {}, images: {}, builds: {} }))
    _test.restart()
    host.active.add("spunto-fc-sbx-oc1")
    host.active.add("spunto-fc-sbx-oc2")
    host.slice = { max: 16 * GIB, current: 2 * GIB }
    const create = (id: string, size: string) => fc.create({ sandboxId: id, name: id, image: "img:1", size, bootstrap: "true", env: { SPUNTO_SANDBOX_TOKEN: "sbx_x" } })
    // 16 + 4 + 8 = 28 GB announced > 1.5 × 16.
    await expect(create("oc3", "large")).rejects.toMatchObject({
      code: "capacity",
      message: expect.stringMatching(/announce 20\.0 GB of RAM.*28\.0 GB would be more than 1\.5× what it gives them \(vms\.slice: 16\.0 GB\)/),
    })
    expect(registry().vms["sbx-oc3"]).toBeUndefined()
    // 16 + 4 + 2 = 22 GB: in.
    await expect(create("oc4", "small")).resolves.toMatchObject({ handle: "sbx-oc4" })
    // The one just admitted counts for the next, before it is even running: 22 + 4 = 26.
    await expect(create("oc5", "default")).rejects.toMatchObject({ code: "capacity" })
    // A higher ratio lets it in; 0 turns the check off.
    process.env.SPUNTO_FC_OVERCOMMIT = "3"
    await expect(create("oc6", "large")).resolves.toMatchObject({ handle: "sbx-oc6" })
    delete process.env.SPUNTO_FC_OVERCOMMIT
  })

  describe("a reserve for what cannot wait (2026-12-31)", () => {
    const kind = (k?: string) => (k ? { labels: { "cloud.kind": k } } : {})
    const input = (id: string, size: string, k?: string, more: object = {}) => ({ sandboxId: id, name: id, image: "img:1", size, bootstrap: "true", env: { SPUNTO_SANDBOX_TOKEN: "sbx_x" }, ...kind(k), ...more })
    /** What a box holds, as its unit's cgroup says it. */
    const holds = (h: string, gib: number) => {
      const dir = join(host.root, "cgroup/vms.slice", `spunto-fc-${h}.service`)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, "memory.current"), `${gib * GIB}\n`)
      writeFileSync(join(dir, "memory.stat"), "anon 0\nfile 0\n")
    }
    beforeEach(() => {
      writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: {}, templates: {}, images: {}, builds: {} }))
      _test.restart()
      process.env.SPUNTO_FC_OVERCOMMIT = "0"
      process.env.SPUNTO_FC_ADMIT_RESERVE_MB = String(20 * 1024)
      process.env.SPUNTO_FC_ADMIT_FLOOR_MB = "4096"
      host.slice = { max: 60 * GIB, current: 0 }
      writeFileSync(join(host.root, "meminfo"), "MemAvailable:   104857600 kB\n")
    })
    afterEach(() => {
      vi.useRealTimers()
      for (const k of ["OVERCOMMIT", "ADMIT_RESERVE_MB", "ADMIT_FLOOR_MB"]) delete process.env[`SPUNTO_FC_${k}`]
    })

    it("a refusal leaves a line: what the box is, its RAM, whether the reserve was counted", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
      const said = () => warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes(" refused ("))
      host.slice.current = 59.5 * GIB
      await expect(fc.create(input("rl-a", "large", "sandbox"))).rejects.toMatchObject({ code: "capacity" })
      await expect(fc.create({ ...input("rl-b", "large", "sandbox"), labels: { "cloud.kind": "sandbox", "cloud.interactive": "1" }, env: { SECRET: "hush" } })).rejects.toMatchObject({ code: "capacity" })
      await expect(fc.checkRoom(input("rl-c", "small", "two\nlines"))).rejects.toMatchObject({ code: "capacity" })
      expect(said()).toEqual([
        expect.stringMatching(/^\[firecracker\] sbx-rl-a refused \(kind "sandbox", 8192 MB of RAM, reserve counted\): not enough memory/),
        expect.stringMatching(/^\[firecracker\] sbx-rl-b refused \(kind "sandbox", interactive, 8192 MB of RAM, reserve not counted\): not enough memory/),
        expect.stringMatching(/^\[firecracker\] sbx-rl-c refused \(kind "two\\nlines", \d+ MB of RAM, reserve not counted\)/),
      ])
      expect(said().join()).not.toMatch(/hush|\n/)
      host.slice.current = 0
      warn.mockClear()
      await fc.checkRoom(input("rl-d", "large", "sandbox"))
      expect(said()).toEqual([])
      warn.mockRestore()
    })

    it("sandboxes, jobs and builds stop at the reserve, the others go on to their floor, a start and a replacement below it", async () => {
      host.slice.current = 39.5 * GIB // 20.5 GB free: 1 GB for the box and 20 kept
      for (const k of ["sandbox", "job", "test"]) await expect(fc.create(input(`rs-${k}`, "large", k))).rejects.toMatchObject({ code: "capacity", message: expect.stringMatching(/^not enough memory.*20\.5 GB free.*21\.0 GB needed to start \(1\.0 GB, and 20\.0 GB kept free/) })
      await expect(fc.checkRoom(input("rs-c", "large", "sandbox"))).rejects.toMatchObject({ code: "capacity" })
      await expect(fc.build({ buildId: "rs", image: "img:1", script: "true", bakeKey: "k" })).rejects.toMatchObject({ code: "capacity" })
      host.slice.current = 55 * GIB
      for (const k of ["service", "database", undefined]) {
        await expect(fc.checkRoom(input(`ok-${k}`, "small", k))).resolves.toEqual({ ok: true })
        _test.held.length = 0
      }
      // What a check held is not counted against the create it was made for.
      host.slice.current = 55.9 * GIB
      await fc.checkRoom(input("ck", "small", "service"))
      await fc.create(input("ck", "small", "service"))
      _test.held.length = 0
      host.slice.current = 57 * GIB // 3 GB: under the floor
      await expect(fc.create(input("fl", "small", "service"))).rejects.toMatchObject({ code: "capacity", message: expect.stringMatching(/3\.0 GB free.*4\.0 GB needed/) })
      await expect(fc.checkRoom(input("fl", "small", "service", { replaces: true }))).resolves.toEqual({ ok: true })
      _test.held.length = 0
      const vm = (h: string, net: number, k: string) => ({ handle: h, sandboxId: h.slice(4), name: h, size: "small", image: "i", net, env: { SPUNTO_SANDBOX_TOKEN: "sbx_x" }, bootstrap: "true", state: "stopped", createdAt: "t", ...kind(k) })
      writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: { "sbx-db": vm("sbx-db", 340, "database"), "sbx-ag": vm("sbx-ag", 341, "sandbox") }, templates: {}, images: {}, builds: {} }))
      _test.restart()
      await fc.start({ handle: "sbx-db" })
      await expect(fc.start({ handle: "sbx-ag" })).rejects.toMatchObject({ code: "capacity" })
      expect(registry().vms["sbx-ag"].state).toBe("stopped")
    })

    it("boxes started in the last 10 minutes count for half of their RAM, whatever they hold yet", async () => {
      vi.useFakeTimers({ toFake: ["Date"] })
      const start = Date.now()
      const go = (id: string) => fc.create(input(id, "large", "sandbox"))
      // One a minute, the slice still empty: 60 GB, 4 expected of each, 21 needed. The eleventh does not fit.
      for (let i = 0; i < 10; i++) {
        vi.setSystemTime(start + i * 40_000)
        await go(`gr${i}`)
      }
      await expect(go("gr-no")).rejects.toMatchObject({ message: expect.stringMatching(/20\.0 GB free.*40\.0 GB held for boxes starting/) })
      // A deployment does not wait for them.
      await expect(fc.checkRoom(input("gr-web", "large", "service"))).resolves.toEqual({ ok: true })
      _test.held.length = 0
      // One of them has taken its half: counted once, by the slice. One is gone: nothing more to expect of it.
      holds("sbx-gr0", 5)
      host.slice.current = 5 * GIB
      await expect(go("gr-no")).rejects.toMatchObject({ code: "capacity" })
      const reg = registry()
      expect(reg.vms["sbx-gr1"].state).toMatch(/creating|running/)
      await fc.destroy({ handle: "sbx-gr1" })
      await until(() => !registry().vms["sbx-gr1"])
      await go("gr-yes")
      // 10 minutes after, they hold what they hold.
      _test.held.length = 0
      vi.setSystemTime(start + 10 * 60_000 + 400_000)
      host.slice.current = 38 * GIB
      await go("gr-late")
    })

    it("a box that waits to be paused still runs: what it is expected to take counts until its turn", async () => {
      vi.useFakeTimers({ toFake: ["Date"] })
      vi.spyOn(console, "warn").mockImplementation(() => {})
      const vms = Array.from({ length: 10 }, (_, i) => ({ handle: `sbx-gw${i}`, sandboxId: `gw${i}`, name: `gw${i}`, size: "large", image: "i", net: 350 + i, env: {}, bootstrap: "true", state: "stopped", kernel: KERNEL_ID, createdAt: "t" }))
      writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: Object.fromEntries(vms.map((v) => [v.handle, v])), templates: {}, images: {}, builds: {} }))
      _test.restart()
      for (const v of vms) await fc.start({ handle: v.handle })
      _test.held.length = 0
      let open!: () => void
      const gate = new Promise<void>((r) => (open = r))
      host.onApi = (_vmm, path) => (path === "/snapshot/create" ? gate : undefined)
      try {
        await fc.pause({ handle: "sbx-gw0" })
        await fc.pause({ handle: "sbx-gw1" })
        host.slice.current = 4 * GIB // 56 free, 4 expected of each of the nine that run
        await expect(fc.create(input("gw-no", "large", "sandbox"))).rejects.toMatchObject({ message: expect.stringMatching(/20\.0 GB free.*36\.0 GB held for boxes starting/) })
      } finally {
        open()
        host.onApi = null
      }
      await until(() => registry().vms["sbx-gw1"].state === "stopped")
      vi.restoreAllMocks()
    })

    it("a box someone waits in front of goes with the services; an existing one gets the label at its start, and loses it", async () => {
      host.slice.current = 50 * GIB // 10 GB: under the reserve, above the floor
      const h = "sbx-ws"
      const mine = { "cloud.kind": "sandbox", "cloud.name": "w" }
      writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: { [h]: { handle: h, sandboxId: "ws", name: "ws", size: "small", image: "i", net: 342, env: { SPUNTO_SANDBOX_TOKEN: "sbx_x" }, bootstrap: "true", state: "stopped", createdAt: "t", labels: mine } }, templates: {}, images: {}, builds: {} }))
      _test.restart()
      await expect(fc.start({ handle: h })).rejects.toMatchObject({ code: "capacity" })
      await expect(fc.start({ handle: h, labels: { "cloud.interactive": 1 } as never })).rejects.toMatchObject({ code: "invalid" })
      expect(registry().vms[h].labels).toEqual(mine)
      host.commands.length = 0
      await fc.start({ handle: h, labels: { "cloud.interactive": "1" } })
      expect(registry().vms[h].labels).toEqual({ ...mine, "cloud.interactive": "1" })
      expect(host.commands.find((c) => c.startsWith("systemd-run"))).toContain("OOMScoreAdjust=-250")
      // Taken back while it runs: its rank follows at once, and nothing is said when nothing moves.
      host.commands.length = 0
      await fc.start({ handle: h, labels: { "cloud.interactive": "0" } })
      await fc.start({ handle: h, labels: { "cloud.interactive": "0" } })
      expect(host.commands.filter((c) => c.startsWith("choom"))).toEqual(["choom -n 0 -p 4242"])
      _test.held.length = 0
      await expect(fc.checkRoom(input("wn", "small", "sandbox"))).rejects.toMatchObject({ code: "capacity" })
      await expect(fc.checkRoom(input("wn", "small", undefined, { labels: { ...mine, "cloud.interactive": "1" } }))).resolves.toEqual({ ok: true })
    })

    it("the night of 2026-12-31 again: of ten boxes of 8 GB in 4 minutes, 73 of 116 GB used, six start", async () => {
      vi.useFakeTimers({ toFake: ["Date"] })
      const start = Date.now()
      host.slice = { max: 116 * GIB, current: 73 * GIB }
      writeFileSync(join(host.root, "meminfo"), "MemAvailable:   104857600 kB\n")
      const said: string[] = []
      for (let i = 0; i < 10; i++) {
        vi.setSystemTime(start + i * 24_000)
        await fc.create(input(`nt${i}`, "large", "sandbox")).then(() => said.push("in"), (e) => said.push(e.code))
      }
      // Expected to take 24 GB of the 43 left, and 48 at the very worst: the reserve is not a guarantee.
      expect(said).toEqual([...Array(6).fill("in"), ...Array(4).fill("capacity")])
    })

    it("off, nothing changes; a value that is not a number is off, and said", async () => {
      host.slice.current = 58.5 * GIB
      delete process.env.SPUNTO_FC_ADMIT_FLOOR_MB
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
      try {
        process.env.SPUNTO_FC_ADMIT_RESERVE_MB = "20G"
        await expect(fc.checkRoom(input("of", "large", "sandbox"))).resolves.toEqual({ ok: true })
        expect(warn.mock.calls.flat().join()).toContain("SPUNTO_FC_ADMIT_RESERVE_MB=20G: not a number of MiB")
      } finally {
        warn.mockRestore()
      }
      const { firecrackerHostInfo } = await import("../src/engine/usage")
      expect((await firecrackerHostInfo()).memoryReserveMb).toBeUndefined()
      process.env.SPUNTO_FC_ADMIT_RESERVE_MB = "20480"
      expect(await firecrackerHostInfo()).toMatchObject({ memoryReserveMb: 20480 })
    })
  })

  it("a box the OOM killer took no longer counts: settled before the admission reads the registry (test-2, 2026-10-20)", async () => {
    // A 16 GB slice at 1.5×: 24 GB announced at most. An xlarge alive, a large the kernel killed.
    const running = (h: string, net: number, size: string) => ({ handle: h, sandboxId: h.slice(4), name: h, size, image: "i", net, env: { SPUNTO_SANDBOX_TOKEN: "sbx_x" }, bootstrap: "true", state: "running", createdAt: "t" })
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: { "sbx-gh1": running("sbx-gh1", 111, "xlarge"), "sbx-gh2": running("sbx-gh2", 112, "large") }, templates: {}, images: {}, builds: {} }))
    _test.restart()
    host.active.add("spunto-fc-sbx-gh1")
    host.active.add("spunto-fc-sbx-gh2")
    await ensureHost()
    // Killed while the daemon runs, and nobody asks about it.
    host.active.delete("spunto-fc-sbx-gh2")
    writeFileSync(join(process.env.SPUNTO_FC_RUN!, "sbx-gh2.exit"), "oom-kill killed KILL\n")
    host.slice = { max: 16 * GIB, current: 2 * GIB }
    // 16 + 8 (the dead large) + 8 = 32 GB would be refused; 16 + 8 = 24 GB: in.
    await expect(fc.create({ sandboxId: "gh3", name: "gh3", image: "img:1", size: "large", bootstrap: "true", env: { SPUNTO_SANDBOX_TOKEN: "sbx_x" } })).resolves.toMatchObject({ handle: "sbx-gh3" })
    expect(registry().vms["sbx-gh2"]).toMatchObject({ state: "stopped", died: { result: "oom-kill" } })
    expect(await fc.describe({ handle: "sbx-gh2" })).toMatchObject({ state: "error", exit: "oom-kill" })
    // A stop asked for: it is just stopped now, no more an error.
    await fc.stop({ handle: "sbx-gh2" })
    expect(registry().vms["sbx-gh2"].died).toBeUndefined()
    expect(await fc.describe({ handle: "sbx-gh2" })).toMatchObject({ state: "stopped" })
  })

  it("a box is not its own neighbour: alone it starts whatever its size, and its start does not count it twice", async () => {
    const h = "sbx-oc7"
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: { [h]: { handle: h, sandboxId: "oc7", name: h, size: "xlarge", image: "i", net: 107, env: { SPUNTO_SANDBOX_TOKEN: "sbx_x" }, bootstrap: "true", state: "stopped", createdAt: "t" } }, templates: {}, images: {}, builds: {} }))
    _test.restart()
    // An xlarge on an 8 GB slice: more than 1.5× by itself — the operator's choice, not refused.
    host.slice = { max: 8 * GIB, current: 0 }
    await fc.start({ handle: h })
    expect(registry().vms[h].state).toBe("running")
    await fc.pause({ handle: h })
    await until(() => registry().vms[h].state === "stopped")
    _test.held.length = 0
    await fc.start({ handle: h })
    expect(registry().vms[h].state).toBe("running")
  })

  it("a start stops a leftover VMM of the same box before measuring the room", async () => {
    const h = "sbx-ad9"
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: { [h]: { handle: h, sandboxId: "ad9", name: h, size: "small", image: "i", net: 90, env: { SPUNTO_SANDBOX_TOKEN: "sbx_x" }, bootstrap: "true", state: "stopped", createdAt: "t" } }, templates: {}, images: {}, builds: {} }))
    _test.restart()
    host.commands.length = 0
    await fc.start({ handle: h })
    const stop = host.commands.indexOf(`systemctl stop spunto-fc-${h}`)
    const measure = host.commands.findIndex((c) => c.startsWith("systemctl show vms.slice"))
    expect(stop).toBeGreaterThanOrEqual(0)
    expect(measure).toBeGreaterThan(stop)
  })
})

describe("Firecracker backend — the registry after a reboot of the machine (RFC 0039 § 16)", () => {
  it("a box `running` with no VMM is stopped at the daemon's start; one the OOM killer took too, and keeps saying so", async () => {
    const vm = (h: string, net: number) => ({ handle: h, sandboxId: h.slice(4), name: h, size: "small", image: "i", net, env: { SPUNTO_SANDBOX_TOKEN: "sbx_x" }, bootstrap: "true", state: "running", createdAt: "t" })
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: { "sbx-rb1": vm("sbx-rb1", 95), "sbx-rb2": vm("sbx-rb2", 96), "sbx-rb3": vm("sbx-rb3", 97) }, templates: {}, images: {}, builds: {} }))
    host.active.add("spunto-fc-sbx-rb3") // still up: a restart of the daemon alone
    writeFileSync(join(process.env.SPUNTO_FC_RUN!, "sbx-rb2.exit"), "oom-kill killed KILL\n")
    _test.restart()
    await ensureHost()
    expect(registry().vms["sbx-rb1"]).toMatchObject({ state: "stopped", stoppedWhy: expect.stringMatching(/not running when the node daemon started/) })
    expect((await fc.describe({ handle: "sbx-rb1" })).detail).toMatch(/^powered off: its microVM was not running/)
    expect(registry().vms["sbx-rb2"]).toMatchObject({ state: "stopped", died: { result: "oom-kill" } })
    expect((await fc.describe({ handle: "sbx-rb2" }))).toMatchObject({ state: "error", exit: "oom-kill" })
    expect(registry().vms["sbx-rb3"].state).toBe("running")
    // A start clears what was seen.
    await fc.start({ handle: "sbx-rb1" })
    expect(registry().vms["sbx-rb1"].stoppedWhy).toBeUndefined()
  })
})

describe("Firecracker backend — a box from before system disks went by size (RFC 0039 § 16)", () => {
  it("has its system disk grown to its size's at its next start, never shrunk", async () => {
    const h = "sbx-gs1"
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: { [h]: { handle: h, sandboxId: "gs1", name: h, size: "large", image: "i", net: 98, env: { SPUNTO_SANDBOX_TOKEN: "sbx_x" }, bootstrap: "true", state: "stopped", createdAt: "t" } }, templates: {}, images: {}, builds: {} }))
    _test.restart()
    host.volsizes.set(`default/spunto/vms/${h}-root`, 10 * 1024 ** 3)
    await fc.start({ handle: h })
    expect(host.volsizes.get(`default/spunto/vms/${h}-root`)).toBe(50 * 1024 ** 3)
    await fc.pause({ handle: h })
    await until(() => registry().vms[h].state === "stopped")
    // Grown by hand beyond it since: left as it is.
    host.volsizes.set(`default/spunto/vms/${h}-root`, 120 * 1024 ** 3)
    host.commands.length = 0
    await fc.start({ handle: h })
    expect(host.commands.some((c) => c.startsWith("zfs set volsize"))).toBe(false)
  })
})

describe("Firecracker backend — memory files in ZFS, PR #458 review", () => {
  const GIB = 1024 ** 3
  const box = (h: string, net: number, extra: Record<string, unknown> = {}) => ({
    handle: h, sandboxId: h.slice(4), name: h, size: "xlarge", image: "i", net, env: { SPUNTO_SANDBOX_TOKEN: "sbx_x" }, bootstrap: "true", state: "running", kernel: KERNEL_ID, createdAt: "t", ...extra,
  })
  const types = () => host.api.filter((c) => c.path === "/snapshot/create").map((c) => c.body.snapshot_type)
  const fresh = async (vms: Record<string, unknown>, templates: Record<string, unknown> = {}) => {
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms, templates, images: {}, builds: {} }))
    _test.restart()
    for (const h of Object.keys(vms)) host.active.add(`spunto-fc-${h}`)
    await ensureHost()
    host.api.length = 0
    host.commands.length = 0
  }

  it("a stop the pool has no room for: nothing written into it, the box shut down cleanly, said why", async () => {
    const h = "sbx-nr1"
    await fresh({ [h]: box(h, 100, { sinceBoot: true }) })
    // An xlarge whose unit holds nothing systemd says: its whole 16 GB, with 5 kept for the disks.
    host.poolFree = 20 * GIB
    await fc.pause({ handle: h })
    await until(() => registry().vms[h].state === "stopped")
    expect(types()).toEqual([])
    expect(host.api.some((c) => c.body?.action_type === "SendCtrlAltDel")).toBe(true)
    expect(registry().vms[h].snapshot).toBeUndefined()
    expect((await fc.describe({ handle: h })).detail).toMatch(/no room in the machine's disk pool/)
  })

  it("a fork the pool has no room for is refused before the pause, the source untouched", async () => {
    const h = "sbx-nr2"
    await fresh({ [h]: box(h, 101, { sinceBoot: true }) })
    host.poolFree = 20 * GIB
    await expect(fc.fork({ handle: h })).rejects.toThrow(/no room in the machine's disk pool/)
    expect(host.api.some((c) => c.path === "/vm")).toBe(false)
    expect(registry().vms[h]).toMatchObject({ state: "running", sinceBoot: true })
  })

  it("a stop whose RAM was written but not merged (the pool filled meanwhile): the VMM was kept, the box shuts down cleanly", async () => {
    const h = "sbx-nr3"
    await fresh({ [h]: box(h, 102, { sinceBoot: true }) })
    host.onSnapshot = () => void (host.poolFree = 4.9 * GIB)
    await fc.pause({ handle: h })
    await until(() => registry().vms[h].state === "stopped")
    expect(types()).toEqual(["Diff"])
    const calls = host.commands.filter((c) => c.startsWith("api ") || c.startsWith("cp ") || c.startsWith("systemctl stop"))
    // Resumed and told to shut down, its VMM stopped after that — never killed with its page cache.
    expect(calls.findIndex((c) => c === "api PUT /actions")).toBeGreaterThan(calls.findIndex((c) => c === "api PUT /snapshot/create"))
    expect(host.commands.some((c) => c.startsWith("cp --sparse=always"))).toBe(false)
    expect(registry().vms[h].snapshot).toBeUndefined()
    expect(existsSync(join(STATE, "scratch", h, "stop"))).toBe(false)
  })

  it("an old file copied in at a first write needs room too", async () => {
    const h = "sbx-nr4"
    const dir = join(STATE, "vms", h)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "mem"), Buffer.alloc(1024 ** 2, 1))
    const snapshot = { vmstate: join(dir, "vmstate"), mem: join(dir, "mem"), own: true, loadable: false, kernel: KERNEL_ID, at: "t" }
    await fresh({ [h]: box(h, 103, { size: "small", diffable: true, snapshot }) })
    host.poolFree = 5 * GIB + 512 * 1024
    // No room for the copy: a Full instead — which has no room either: shut down cleanly.
    await fc.pause({ handle: h })
    await until(() => registry().vms[h].state === "stopped")
    expect(host.commands.some((c) => c.startsWith(`cp --sparse=always ${join(dir, "mem")}`))).toBe(false)
    expect(types()).toEqual([])
  })

  it("the scratch on a ZFS host: only a mount of its own dataset, uncompressed, will do", () => {
    const ds = "default/spunto/scratch"
    const path = "/var/lib/spunto-fc/scratch"
    expect(scratchProblem(`rpool/var /var zfs rw 0 0\n${ds} ${path} zfs rw 0 0\n`, ds, "off", path)).toBeUndefined()
    expect(scratchProblem(`rpool/var /var zfs rw 0 0\n`, ds, "off", path)).toMatch(/not a mount point/)
    expect(scratchProblem(`rpool/other ${path} zfs rw 0 0\n`, ds, "off", path)).toMatch(/mounted from rpool\/other/)
    expect(scratchProblem(`${ds} ${path} zfs rw 0 0\n`, ds, "lz4", path)).toMatch(/compression=lz4/)
  })

  it("a restart empties the scratch without removing it (it may be a mount point)", async () => {
    await fresh({})
    mkdirSync(join(STATE, "scratch", "sbx-x"), { recursive: true })
    writeFileSync(join(STATE, "scratch", "sbx-x", "stop"), "x")
    const { statSync: st } = await import("node:fs")
    const ino = st(join(STATE, "scratch")).ino
    _test.restart()
    await ensureHost()
    expect(existsSync(join(STATE, "scratch", "sbx-x", "stop"))).toBe(false)
    expect(st(join(STATE, "scratch")).ino).toBe(ino)
  })

  it("a fork's copy whose load fails is not left with the source's RAM loadable", async () => {
    const src = "sbx-fl1"
    await fresh({ [src]: box(src, 104, { size: "small", sinceBoot: true }) })
    const { ref } = await fc.fork({ handle: src })
    await until(() => registry().templates[ref]?.state === "ready")
    host.apiFailing = /^\/snapshot\/load$/
    await fc.create({ sandboxId: "fl2", name: "fl2", image: "i", from: ref, bootstrap: "true", env: { SPUNTO_SANDBOX_TOKEN: "sbx_copy" } })
    await until(() => registry().vms["sbx-fl2"].state !== "creating")
    expect(registry().vms["sbx-fl2"].state).toBe("error")
    expect(registry().vms["sbx-fl2"].snapshot).toBeUndefined()
  })

  it("a copy under another kernel: the fork's memory goes at once, nothing renamed for the copy", async () => {
    const src = "sbx-fk3"
    await fresh({ [src]: box(src, 105, { size: "small", kernel: "an-old-kernel", sinceBoot: true }) })
    const { ref } = await fc.fork({ handle: src })
    await until(() => registry().templates[ref]?.state === "ready")
    host.commands.length = 0
    await fc.create({ sandboxId: "fk4", name: "fk4", image: "i", from: ref, bootstrap: "true", env: { SPUNTO_SANDBOX_TOKEN: "sbx_copy" } })
    await until(() => registry().vms["sbx-fk4"].state !== "creating")
    expect(registry().vms["sbx-fk4"].state).toBe("running")
    expect(host.commands.some((c) => c.startsWith("zfs rename"))).toBe(false)
    expect(host.commands).toContain(`zfs destroy default/spunto/mem/${src}@${ref}`)
    expect(existsSync(join(STATE, "mem", ref))).toBe(false)
    expect(registry().templates[ref]).toBeUndefined()
  })

  it("a model still loaded by a running box is not touched — no promote, `@ready` kept — until the box is gone", async () => {
    const tpl = { ref: "usr-mp", handle: "sbx-gone", size: "small", kind: "user", state: "ready", vmstate: join(STATE, "mem", "usr-mp", "vmstate"), mem: join(STATE, "mem", "usr-mp", "mem"), kernel: KERNEL_ID, createdAt: "t" }
    await fresh({ "sbx-mp1": box("sbx-mp1", 106, { size: "small", base: join(STATE, "mem", "usr-mp", "mem") }) }, { "usr-mp": tpl })
    mkdirSync(join(STATE, "mem", "usr-mp"), { recursive: true })
    host.snapClones.set("default/spunto/mem/usr-mp", "default/spunto/mem/sbx-other\n")
    await fc.deleteTemplate({ ref: "usr-mp" })
    expect(host.commands.some((c) => c.startsWith("zfs promote") || c.startsWith("zfs destroy -r default/spunto/mem/usr-mp"))).toBe(false)
    expect(registry().memGraveyard).toEqual(["usr-mp"])
    // Still mapped at the sweep; then the box stops (its base cleared) and the sweep takes it.
    await _test.sweepMem()
    expect(existsSync(join(STATE, "mem", "usr-mp"))).toBe(true)
    host.active.delete("spunto-fc-sbx-mp1")
    host.snapClones.delete("default/spunto/mem/usr-mp")
    await _test.sweepMem()
    expect(existsSync(join(STATE, "mem", "usr-mp"))).toBe(false)
    expect(registry().memGraveyard).toEqual([])
  })

  it("the sweep does not destroy a name a box took back meanwhile", async () => {
    await fresh({})
    const r = JSON.parse(readFileSync(join(STATE, "registry.json"), "utf8"))
    r.memGraveyard = ["sbx-rb1"]
    writeFileSync(join(STATE, "registry.json"), JSON.stringify(r))
    _test.restart()
    await ensureHost()
    mkdirSync(join(STATE, "mem", "sbx-rb1"), { recursive: true })
    // The rebuilt box's operation holds its lock, and takes the name back before the sweep gets it.
    let release!: () => void
    const held = _test.serial("sbx-rb1", () => new Promise<void>((r) => (release = r)))
    const sweep = _test.sweepMem()
    await until(() => !!release)
    _test.forgive("sbx-rb1")
    release()
    await held
    await sweep
    expect(existsSync(join(STATE, "mem", "sbx-rb1"))).toBe(true)
  })

  it("a model still in an old file, loaded by two boxes: moved in once, then each box clones it", async () => {
    const model = join(STATE, "templates", "usr-two", "mem")
    mkdirSync(join(STATE, "templates", "usr-two"), { recursive: true })
    writeFileSync(model, "model")
    const tpl = { ref: "usr-two", handle: "sbx-y", size: "small", kind: "user", state: "ready", vmstate: join(STATE, "templates", "usr-two", "vmstate"), mem: model, kernel: KERNEL_ID, createdAt: "t" }
    await fresh({ "sbx-tw1": box("sbx-tw1", 107, { size: "small", base: model }), "sbx-tw2": box("sbx-tw2", 108, { size: "small", base: model }) }, { "usr-two": tpl })
    await Promise.all([fc.pause({ handle: "sbx-tw1" }), fc.pause({ handle: "sbx-tw2" })])
    await until(() => registry().vms["sbx-tw1"].state === "stopped" && registry().vms["sbx-tw2"].state === "stopped")
    expect(host.commands.filter((c) => c.startsWith(`cp --sparse=always ${model} `))).toEqual([`cp --sparse=always ${model} ${join(STATE, "mem", "usr-two", "mem")}`])
    for (const h of ["sbx-tw1", "sbx-tw2"]) expect(host.commands).toContain(`zfs clone default/spunto/mem/usr-two@ready default/spunto/mem/${h}`)
    expect(types()).toEqual(["Diff", "Diff"])
    expect(registry().templates["usr-two"].mem).toBe(join(STATE, "mem", "usr-two", "mem"))
  })
})

describe("Firecracker backend — the jailer: a chroot and a uid per VMM (RFC 0039 § 21)", () => {
  const box = (h: string, net: number, extra: Record<string, unknown> = {}) => ({
    handle: h,
    sandboxId: h.slice(4),
    name: h,
    size: "large",
    image: "i",
    net,
    env: { SPUNTO_SANDBOX_TOKEN: "sbx_x" },
    bootstrap: "true",
    state: "stopped",
    kernel: KERNEL_ID,
    createdAt: "t",
    ...extra,
  })
  const fresh = async (vms: Record<string, unknown>, templates: Record<string, unknown> = {}) => {
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms, templates, images: {}, builds: {} }))
    _test.restart()
    for (const [h, vm] of Object.entries(vms)) if ((vm as { state: string }).state === "running") host.active.add(`spunto-fc-${h}`)
    await ensureHost()
    host.api.length = 0
    host.commands.length = 0
  }
  const jail = (h: string) => join(STATE, "jail", "firecracker", h, "root")

  it("boots under the jailer: its own uid, its netns, its CPU bounded, its drives and kernel in its chroot", async () => {
    const h = "sbx-j1"
    await fresh({ [h]: box(h, 300) })
    host.zvolsAreDevices = true
    try {
      await fc.start({ handle: h })
    } finally {
      host.zvolsAreDevices = false
    }
    const uid = uidOf(300)
    expect(uid).toBe(2_000_000_300)
    const spawn = host.commands.find((c) => c.startsWith("systemd-run") && c.includes(`--unit=spunto-fc-${h}`))!
    expect(spawn).toContain(`--slice=vms.slice`)
    expect(spawn).toContain(`-p CPUQuota=450% -p CPUWeight=100`)
    expect(spawn).toContain(
      `${join(host.root, "opt/bin/jailer")} --id ${h} --exec-file ${join(host.root, "opt/bin/firecracker")} --uid ${uid} --gid ${uid} --chroot-base-dir ${join(STATE, "jail")} --netns /run/netns/fc300 -- --api-sock /run/api.sock`,
    )
    expect(spawn).not.toContain("launch.sh")
    // Its tap is its own: a VMM without capabilities opens no other.
    expect(host.commands.some((c) => c.includes(`ip tuntap add tap0 mode tap user ${uid} group ${uid}`))).toBe(true)
    // Its drives at the paths a VMM has always had (a snapshot names them), as device nodes of its own.
    const drive = join(jail(h), STATE, "drive")
    expect(host.commands).toContain(`mknod -m 600 ${drive}/root b 230 16`)
    expect(host.commands).toContain(`chown ${uid}:${uid} ${drive}/root ${drive}/ws`)
    expect(host.commands).toContain(`mknod -m 600 ${drive}/ws b 230 16`)
    expect(host.commands).toContain(`mount --bind -o ro ${process.env.SPUNTO_FC_KERNEL} ${join(jail(h), "vmlinux")}`)
    expect(host.api.find((c) => c.path === "/boot-source")!.body.kernel_image_path).toBe("/vmlinux")
    expect(host.api.find((c) => c.path === "/drives/root")!.body.path_on_host).toBe(join(STATE, "drive", "root"))
    // Firecracker 1.17: both writable drives offer discard.
    expect(host.api.filter((c) => c.path.startsWith("/drives/")).map((c) => c.body.discard)).toEqual([true, true])
    expect(host.api.at(-1)!.jail).toBe(jail(h))
  })

  it("its RAM goes through its jail: own directories its uid's, bound for the call and unbound after; a stop removes the jail", async () => {
    const h = "sbx-j2"
    await fresh({ [h]: box(h, 301, { state: "running", sinceBoot: true }) })
    host.active.add(`spunto-fc-${h}`)
    const uid = uidOf(301)
    await fc.pause({ handle: h })
    await until(() => registry().vms[h].state === "stopped")
    const create = host.api.find((c) => c.path === "/snapshot/create")!
    // The VMM was given paths in its chroot, which were its own directories on the host.
    expect(create.given.snapshot_path).toMatch(/^\/mem\/[0-9a-f]{8}\/vmstate\.new$/)
    expect(create.given.mem_file_path).toMatch(/^\/mem\/[0-9a-f]{8}\/stop$/)
    expect(create.body.snapshot_path).toBe(join(STATE, "mem", h, "vmstate.new"))
    expect(create.body.mem_file_path).toBe(join(STATE, "scratch", h, "stop"))
    expect(host.commands).toContain(`chown ${uid}:${uid} ${join(STATE, "mem", h)}`)
    expect(host.commands).toContain(`chown ${uid}:${uid} ${join(STATE, "scratch", h)}`)
    // Bound before the pause, unbound after the snapshot: nothing of the host stays in the jail.
    const at = (re: RegExp) => host.commands.findIndex((c) => re.test(c))
    expect(at(/^mount --bind .*\/scratch\//)).toBeLessThan(at(/^api PATCH \/vm Paused/))
    expect(at(/^umount -l .*\/mem\//)).toBeGreaterThan(at(/^api PUT \/snapshot\/create/))
    expect([...host.mounts].filter((m) => m.startsWith(`${jail(h)}/`))).toEqual([])
    // The VMM gone, its jail goes, never across a mount.
    expect(host.commands).toContain(`rm -rf --one-file-system ${join(STATE, "jail", "firecracker", h)}`)
    expect(existsSync(jail(h))).toBe(false)

    // Its own RAM, loaded: its uid's to read.
    host.commands.length = 0
    await fc.start({ handle: h })
    const load = host.api.find((c) => c.path === "/snapshot/load")!
    expect(load.given.mem_backend.backend_path).toMatch(/^\/mem\/[0-9a-f]{8}\/mem$/)
    expect(load.body.mem_backend.backend_path).toBe(join(STATE, "mem", h, "mem"))
    expect(host.commands).toContain(`chown ${uid}:${uid} ${join(STATE, "mem", h)} ${join(STATE, "mem", h, "vmstate")} ${join(STATE, "mem", h, "mem")}`)
    // What stays bound while it runs: its drives and its kernel (files here; the drives are device nodes on a real host).
    expect([...host.mounts].filter((m) => m.startsWith(`${jail(h)}/`)).sort()).toEqual([join(jail(h), STATE, "drive", "root"), join(jail(h), STATE, "drive", "ws"), join(jail(h), "vmlinux")].sort())
  })

  it("a model's memory is root's, read-only to the boxes loading it", async () => {
    const ref = "usr-jm"
    mkdirSync(join(STATE, "mem", ref), { recursive: true })
    for (const f of ["mem", "vmstate"]) writeFileSync(join(STATE, "mem", ref, f), "x")
    const tpl = { ref, handle: "sbx-gone", size: "small", kind: "user", state: "ready", vmstate: join(STATE, "mem", ref, "vmstate"), mem: join(STATE, "mem", ref, "mem"), kernel: KERNEL_ID, createdAt: "t" }
    await fresh({}, { [ref]: tpl })
    host.missing.add("default/spunto/ws/jm1")
    await fc.create({ sandboxId: "jm1", name: "jm1", image: "i", size: "small", env: { SPUNTO_SANDBOX_TOKEN: "sbx_y" }, bootstrap: "true", from: ref })
    await until(() => registry().vms["sbx-jm1"]?.state !== "creating")
    expect(registry().vms["sbx-jm1"].state).toBe("running")
    expect(host.api.find((c) => c.path === "/snapshot/load")!.jail).toBe(jail("sbx-jm1"))
    const dir = join(STATE, "mem", ref)
    expect(host.commands).toContain(`chown 0:0 ${dir} ${dir}/vmstate ${dir}/mem`)
    expect(host.commands).toContain(`chmod 755 ${dir}`)
    expect(host.commands).toContain(`chmod 644 ${dir}/vmstate ${dir}/mem`)
    expect(host.commands.some((c) => c.startsWith("chown 2") && c.includes(dir))).toBe(false)
    host.missing.delete("default/spunto/ws/jm1")
  })

  it("a VMM from before the jailer, still running, is reached as before; its next start is jailed, its tap made again for its uid", async () => {
    const h = "sbx-j3"
    await fresh({ [h]: box(h, 302, { state: "running", sinceBoot: true }) })
    host.active.add(`spunto-fc-${h}`)
    writeFileSync(join(process.env.SPUNTO_FC_RUN!, `${h}.sock`), "")
    await fc.pause({ handle: h })
    await until(() => registry().vms[h].state === "stopped")
    const create = host.api.find((c) => c.path === "/snapshot/create")!
    expect(create.body.snapshot_path).toBe(vmmPath(join(STATE, "mem", h, "vmstate.new")))
    expect(create.jail).toBeNull()
    expect(host.commands.some((c) => c.startsWith("mount"))).toBe(false)
    expect(existsSync(join(process.env.SPUNTO_FC_RUN!, `${h}.sock`))).toBe(false)

    // Its RAM, taken outside a jail, loads in one: same drive paths, its files made its uid's.
    host.commands.length = 0
    host.tapOwner = "1234"
    try {
      await fc.start({ handle: h })
    } finally {
      host.tapOwner = ""
    }
    expect(host.commands.some((c) => c.startsWith("systemd-run") && c.includes("--uid 2000000302"))).toBe(true)
    expect(host.commands.some((c) => c.includes("ip link del tap0") && c.includes("user 2000000302"))).toBe(true)
    expect(host.api.find((c) => c.path === "/snapshot/load")!.jail).toBe(jail(h))
  })

  it("at the daemon's start: CPU limits on the VMMs running (those from before included), the jails of dead ones removed", async () => {
    const h = "sbx-j4"
    mkdirSync(jail("sbx-dead"), { recursive: true })
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: { [h]: box(h, 303, { state: "running", size: "small" }) }, templates: {}, images: {}, builds: {} }))
    _test.restart()
    host.active.add(`spunto-fc-${h}`)
    host.commands.length = 0
    await ensureHost()
    expect(host.commands).toContain(`systemctl set-property --runtime spunto-fc-${h} CPUQuota=150% CPUWeight=100`)
    expect(existsSync(jail("sbx-dead"))).toBe(false)
    expect(existsSync(jail(h))).toBe(true)
  })

  it("who goes first when the memory runs out: set at a start and on the VMMs running at the daemon's, a database last", async () => {
    const labels = { db: { "cloud.kind": "database" }, web: { "cloud.kind": "service" }, job: { "cloud.kind": "job" }, pr: { "cloud.kind": "test" }, ci: { "cloud.kind": "sandbox", "cloud.restartable": "1" }, dev: { "cloud.kind": "sandbox" }, none: undefined }
    const scores = { db: -500, web: -250, job: 0, pr: 250, ci: 250, dev: 0, none: 0 }
    const names = Object.keys(labels) as (keyof typeof labels)[]
    const vms = (state: string) => Object.fromEntries(names.map((n, i) => [`sbx-${n}`, box(`sbx-${n}`, 320 + i, { state, size: "nano", labels: labels[n] })]))

    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: vms("running"), templates: {}, images: {}, builds: {} }))
    _test.restart()
    for (const n of names) host.active.add(`spunto-fc-sbx-${n}`)
    host.commands.length = 0
    await ensureHost()
    // Nothing is said of the ones that keep the default.
    expect(host.commands.filter((c) => c.startsWith("choom")).sort()).toEqual(["choom -n -250 -p 4242", "choom -n -500 -p 4242", "choom -n 250 -p 4242", "choom -n 250 -p 4242"])

    for (const n of names) host.active.delete(`spunto-fc-sbx-${n}`)
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: vms("stopped"), templates: {}, images: {}, builds: {} }))
    _test.restart()
    for (const n of names) {
      host.commands.length = 0
      await fc.start({ handle: `sbx-${n}` })
      const spawn = host.commands.find((c) => c.startsWith("systemd-run") && c.includes(`--unit=spunto-fc-sbx-${n}`))!
      expect(/OOMScoreAdjust=(\S+)/.exec(spawn)?.[1] ?? "0", n).toBe(String(scores[n]))
    }
    const { oomScoreOf } = await import("../src/engine/oom-priority")
    // A database is never made the first to go, and a kind from elsewhere is not a property of the table's prototype.
    expect(oomScoreOf({ labels: { "cloud.kind": "database", "cloud.restartable": "1" } })).toBe(-500)
    expect(oomScoreOf({ labels: { "cloud.kind": "constructor" } })).toBe(0)
  })

  it("limits, ids and device numbers", () => {
    // One share per box, whatever its size: a box of 8 busy vCPUs does not take 8 shares to its 1-vCPU neighbour's one.
    expect(cpuLimits(1)).toEqual(["CPUQuota=150%", "CPUWeight=100"])
    expect(cpuLimits(8)).toEqual(["CPUQuota=850%", "CPUWeight=100"])
    // A nano's quarter core, a micro's half: the margin for the VMM's threads shrinks with the box.
    expect(cpuLimits(0.25)).toEqual(["CPUQuota=38%", "CPUWeight=100"])
    expect(cpuLimits(0.5)).toEqual(["CPUQuota=75%", "CPUWeight=100"])
    process.env.SPUNTO_FC_CPU_WEIGHT = "vcpu"
    expect(cpuLimits(8)).toEqual(["CPUQuota=850%", "CPUWeight=800"])
    delete process.env.SPUNTO_FC_CPU_WEIGHT
    process.env.SPUNTO_FC_CPU_MARGIN = "0"
    expect(cpuLimits(2)).toEqual(["CPUQuota=200%", "CPUWeight=100"])
    process.env.SPUNTO_FC_CPU_LIMITS = "0"
    expect(cpuLimits(2)).toEqual([])
    delete process.env.SPUNTO_FC_CPU_LIMITS
    delete process.env.SPUNTO_FC_CPU_MARGIN
    expect(jailIdOf("sbx-0bhm3vynjwdbjr0ipbjvl")).toBe("sbx-0bhm3vynjwdbjr0ipbjvl")
    expect(jailIdOf("sbx-a_b")).toMatch(/^sbx-a-b-[0-9a-f]{16}$/)
    expect(jailIdOf("sbx-a_b")).not.toBe(jailIdOf("sbx-a-b"))
    expect(jailIdOf(`bld-${"x".repeat(80)}`).length).toBeLessThanOrEqual(64)
    expect(blockDeviceOf("block special file e6 a0\n")).toEqual({ major: 230, minor: 160 })
    expect(blockDeviceOf("regular file 0 0")).toBeUndefined()
    expect(tapOwnerOf("    tun type tap pi off vnet_hdr on persist on user 2000001000 group 2000001000 addrgenmode eui64")).toBe(2_000_001_000)
    expect(tapOwnerOf("    tun type tap pi off vnet_hdr on persist on addrgenmode eui64")).toBeUndefined()
  })
})

describe("Firecracker backend — the network, the disks and the host's measures (RFC 0039 § 22)", () => {
  const box = (h: string, net: number, extra: Record<string, unknown> = {}) => ({
    handle: h,
    sandboxId: h.slice(4),
    name: h,
    size: "small",
    image: "i",
    net,
    env: { SPUNTO_SANDBOX_TOKEN: "sbx_x" },
    bootstrap: "true",
    state: "stopped",
    kernel: KERNEL_ID,
    createdAt: "t",
    ...extra,
  })
  const fresh = async (vms: Record<string, unknown>) => {
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms, templates: {}, images: {}, builds: {} }))
    _test.restart()
    for (const [h, vm] of Object.entries(vms)) if ((vm as { state: string }).state === "running") host.active.add(`spunto-fc-${h}`)
    await ensureHost()
    host.api.length = 0
    host.commands.length = 0
  }
  const veth = (net: number) => mkdirSync(join(host.root, "sysnet", `fcv${net}`, "statistics"), { recursive: true })

  it("the machine's two IFBs, one HTB each: the boxes' total, and a default class", async () => {
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: {}, templates: {}, images: {}, builds: {} }))
    mkdirSync(join(host.root, "sysnet", "eth0"), { recursive: true })
    writeFileSync(join(host.root, "sysnet", "eth0", "speed"), "1000\n")
    _test.restart()
    host.ifbs.clear()
    host.commands.length = 0
    await ensureHost()
    for (const dev of ["fcifbu", "fcifbd"]) {
      expect(host.commands).toContain(`ip link add ${dev} type ifb`)
      expect(host.commands).toContain(`tc qdisc replace dev ${dev} root handle 1: htb default ffff`)
      // 95 % of the link: the queue must be ours, not the uplink's (fair per flow, not per box).
      expect(host.commands).toContain(`tc class replace dev ${dev} parent 1: classid 1:1 htb rate 950mbit ceil 950mbit burst 580k cburst 580k quantum 131072`)
      expect(host.commands).toContain(`tc class replace dev ${dev} parent 1:1 classid 1:ffff htb rate 1mbit ceil 200mbit burst 123k cburst 123k quantum 131072`)
    }
    rmSync(join(host.root, "sysnet", "eth0"), { recursive: true, force: true })
  })

  it("a box's start shapes its veth both ways through its class, and closes port 25 in its namespace", async () => {
    const h = "sbx-n1"
    await fresh({ [h]: box(h, 400) })
    host.smtpRules.clear()
    await fc.start({ handle: h })
    const cls = netClassOf(400)
    expect(cls).toBe("1:1a0")
    for (const dev of ["fcifbu", "fcifbd"]) {
      expect(host.commands).toContain(`tc class replace dev ${dev} parent 1:1 classid ${cls} htb rate 1mbit ceil 200mbit burst 123k cburst 123k quantum 131072`)
      expect(host.commands).toContain(`tc qdisc replace dev ${dev} parent ${cls} fq_codel`)
    }
    expect(host.commands).toContain(`tc qdisc add dev fcv400 clsact`)
    expect(host.commands).toContain(`tc filter add dev fcv400 ingress pref 1 handle 1 matchall action skbedit priority ${cls} pipe action mirred egress redirect dev fcifbu`)
    expect(host.commands).toContain(`tc filter add dev fcv400 egress pref 1 handle 1 matchall action skbedit priority ${cls} pipe action mirred egress redirect dev fcifbd`)
    expect(host.commands).toContain("ip netns exec fc400 iptables -I FORWARD 1 -i tap0 -p tcp --dport 25 -j REJECT --reject-with tcp-reset")
    // A second start finds the rule: not twice.
    host.commands.length = 0
    await fc.stop({ handle: h })
    await until(() => registry().vms[h].state === "stopped")
    await fc.start({ handle: h })
    expect(host.commands.filter((c) => c.includes("--dport 25") && c.includes(" -I "))).toHaveLength(0)
    // Destroyed: its classes go with its network.
    host.commands.length = 0
    await fc.destroy({ handle: h })
    await until(() => !registry().vms[h])
    expect(host.commands).toContain(`tc class del dev fcifbu classid ${cls}`)
    expect(host.commands).toContain(`tc class del dev fcifbd classid ${cls}`)
  })

  it("at the daemon's start, the boxes from before get their share and lose port 25 — running, untouched; an allowed one gets it back", async () => {
    const [a, b] = ["sbx-n2", "sbx-n3"]
    veth(401)
    veth(402)
    host.smtpRules.clear()
    host.smtpRules.add("fc402")
    process.env.SPUNTO_FC_SMTP_ALLOW = "n3, other"
    // Namespaces, and a host, from before the rule against forged sources.
    host.failing = / -C (FORWARD -i tap0 !|DOCKER-USER -i fcv\+ !)/
    try {
      writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: { [a]: box(a, 401, { state: "running" }), [b]: box(b, 402, { state: "running" }) }, templates: {}, images: {}, builds: {} }))
      _test.restart()
      host.active.add(`spunto-fc-${a}`)
      host.active.add(`spunto-fc-${b}`)
      host.commands.length = 0
      await ensureHost()
    } finally {
      delete process.env.SPUNTO_FC_SMTP_ALLOW
      host.failing = null
    }
    expect(host.commands).toContain(`tc filter add dev fcv401 ingress pref 1 handle 1 matchall action skbedit priority ${netClassOf(401)} pipe action mirred egress redirect dev fcifbu`)
    expect(host.commands).toContain(`tc filter add dev fcv402 egress pref 1 handle 1 matchall action skbedit priority ${netClassOf(402)} pipe action mirred egress redirect dev fcifbd`)
    expect(host.smtpRules.has("fc401")).toBe(true)
    expect(host.smtpRules.has("fc402")).toBe(false)
    // Their own source only, and host-wide for any namespace.
    expect(host.commands).toContain("ip netns exec fc401 iptables -I FORWARD 1 -i tap0 ! -s 172.16.0.2 -j DROP")
    expect(host.commands).toContain("iptables -t filter -I DOCKER-USER 1 -i fcv+ ! -s 10.89.0.0/16 -j DROP")
    // Nothing stopped or started.
    expect(host.commands.some((c) => c.startsWith("systemd-run") || c.startsWith("systemctl stop"))).toBe(false)
    expect(host.active.has(`spunto-fc-${a}`) && host.active.has(`spunto-fc-${b}`)).toBe(true)
  })

  it("a machine without IFB runs its boxes unshaped — port 25 still closed", async () => {
    const h = "sbx-n7"
    host.failing = /type ifb/
    try {
      writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: { [h]: box(h, 406) }, templates: {}, images: {}, builds: {} }))
      _test.restart()
      host.ifbs.clear()
      host.smtpRules.clear()
      await ensureHost()
      host.commands.length = 0
      await fc.start({ handle: h })
    } finally {
      host.failing = null
    }
    expect(registry().vms[h].state).toBe("running")
    expect(host.commands.some((c) => c.startsWith("tc "))).toBe(false)
    expect(host.smtpRules.has("fc406")).toBe(true)
  })

  it("grow stops at the machine's ceiling, SPUNTO_FC_MAX_ROOT_GB / SPUNTO_FC_MAX_WS_GB", async () => {
    const h = "sbx-n4"
    await fresh({ [h]: box(h, 403) })
    process.env.SPUNTO_FC_MAX_ROOT_GB = "80"
    process.env.SPUNTO_FC_MAX_WS_GB = "40"
    try {
      expect(maxDiskGb()).toEqual({ root: 80, ws: 40 })
      await expect(fc.grow({ handle: h, disk: "root", gb: 81 })).rejects.toThrow(/between 1 and 80/)
      await expect(fc.grow({ handle: h, disk: "workspace", gb: 41 })).rejects.toThrow(/between 1 and 40/)
      await fc.grow({ handle: h, disk: "root", gb: 80 })
      expect(await fc.grow({ handle: h, disk: "workspace", gb: 40 })).toMatchObject({ disks: { root: 80, workspace: 40 } })
    } finally {
      delete process.env.SPUNTO_FC_MAX_ROOT_GB
      delete process.env.SPUNTO_FC_MAX_WS_GB
    }
    expect(maxDiskGb()).toEqual({ root: 200, ws: 500 })
  })

  it("each running box's usage, from the host: its unit's cgroup, its veth, its zvols in ZFS's kstats", async () => {
    const h = "sbx-n5"
    await fresh({ [h]: box(h, 404, { state: "running" }), "sbx-n6": box("sbx-n6", 405) })
    const cg = join(host.root, "cgroup", "vms.slice", `spunto-fc-${h}.service`)
    mkdirSync(cg, { recursive: true })
    writeFileSync(join(cg, "cpu.stat"), "usage_usec 1500000\nuser_usec 1000000\n")
    writeFileSync(join(cg, "memory.current"), `${3 * 1024 ** 3}\n`)
    writeFileSync(join(cg, "memory.peak"), `${4 * 1024 ** 3}\n`)
    writeFileSync(join(cg, "memory.stat"), `anon ${2 * 1024 ** 3}\nfile ${1024 ** 3}\nshmem 0\nfile_dirty 0\nfile_writeback 0\n`)
    veth(404)
    writeFileSync(join(host.root, "sysnet", "fcv404", "statistics", "rx_bytes"), "1000\n")
    writeFileSync(join(host.root, "sysnet", "fcv404", "statistics", "tx_bytes"), "5000\n")
    mkdirSync(join(host.root, "kstat"), { recursive: true })
    const kstat = (name: string, dataset: string, r: number, w: number) =>
      writeFileSync(join(host.root, "kstat", name), `26 1 0x01 24 6784 1 2\nname type data\ndataset_name 7 ${dataset}\nwrites 4 ${w}\nnwritten 4 ${w * 4096}\nreads 4 ${r}\nnread 4 ${r * 4096}\n`)
    kstat("objset-0x1", `default/spunto/vms/${h}-root`, 10, 2)
    kstat("objset-0x2", "default/spunto/ws/n5", 5, 1)
    kstat("objset-0x3", "default/spunto/images/abc", 99, 0)
    writeFileSync(join(host.root, "kstat", "iostats"), "nothing\n")
    const u = (await fc.usage()) as { boxes: Record<string, unknown> }
    expect(Object.keys(u.boxes)).toEqual([h])
    expect(u.boxes[h]).toEqual({
      cpuUsec: 1_500_000,
      memoryBytes: 3 * 1024 ** 3,
      memoryPeakBytes: 4 * 1024 ** 3,
      ramBytes: 2 * 1024 ** 3,
      netTxBytes: 1000,
      netRxBytes: 5000,
      diskReadBytes: 15 * 4096,
      diskWrittenBytes: 3 * 4096,
      diskReads: 15,
      diskWrites: 3,
    })
  })

  it("shaping, SMTP and the parsers", () => {
    expect(netShaping()).toMatchObject({ ceil: 200, total: 1000 })
    expect(netShaping(10_000)).toMatchObject({ ceil: 200, total: 9500 })
    process.env.SPUNTO_FC_NET_MBIT = "500"
    process.env.SPUNTO_FC_NET_TOTAL_MBIT = "300"
    // A ceiling above the total is the total.
    expect(netShaping(1000)).toMatchObject({ ceil: 300, total: 300 })
    expect(netShaping(1000).box("1:20")).toEqual(["parent", "1:1", "classid", "1:20", "htb", "rate", "1mbit", "ceil", "300mbit", "burst", "184k", "cburst", "184k", "quantum", "131072"])
    delete process.env.SPUNTO_FC_NET_MBIT
    delete process.env.SPUNTO_FC_NET_TOTAL_MBIT
    const show = "filter protocol all pref 1 matchall chain 0 handle 0x1 \n  not_in_hw\n\taction order 1: skbedit  priority 1:3f8 pipe\n\taction order 2: mirred (Egress Redirect to device fctstu) stolen\n"
    expect(redirectsTo(show, "1:3f8", "fctstu")).toBe(true)
    expect(redirectsTo(show, "1:3f", "fctstu")).toBe(false)
    expect(redirectsTo(show, "1:3f8", "fctstd")).toBe(false)
    expect(redirectsTo("", "1:3f8", "fctstu")).toBe(false)
    expect(netClassOf(0)).toBe("1:10")
    expect(netClassOf(16383)).toBe("1:400f")
    expect(smtpOpen("abc")).toBe(false)
    process.env.SPUNTO_FC_SMTP_ALLOW = "abc,def"
    expect([smtpOpen("abc"), smtpOpen("def"), smtpOpen("ab"), smtpOpen(undefined)]).toEqual([true, true, false, false])
    delete process.env.SPUNTO_FC_SMTP_ALLOW
    process.env.SPUNTO_FC_SMTP = "open"
    expect(smtpOpen(undefined)).toBe(true)
    delete process.env.SPUNTO_FC_SMTP
    expect(unitCgroups("Id=spunto-fc-a.service\nControlGroup=/vms.slice/spunto-fc-a.service\n\nId=spunto-fc-b.service\nControlGroup=\n")).toEqual(new Map([["spunto-fc-a", "/vms.slice/spunto-fc-a.service"]]))
    expect(objsetStats("name type data\ndataset_name 7 p/x\nwrites 4 3\nnwritten 4 12\nreads 4 1\nnread 4 4\n")).toEqual({ dataset: "p/x", reads: 1, nread: 4, writes: 3, nwritten: 12 })
    expect(objsetStats("name type data\n")).toBeUndefined()
  })
})

describe("Firecracker backend — traces (OpenTelemetry)", () => {
  const image = "img:otel"
  const env = { SPUNTO_SANDBOX_TOKEN: "sbx_x" }
  const fresh = () => {
    const id = _test.imageIdOf(image)
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: {}, templates: {}, images: { [id]: { id, image, state: "ready", createdAt: "t" } }, builds: {} }))
    _test.restart()
  }

  it("without an SDK: no trace id in the answers, the boxes made, paused and forked as before", async () => {
    fresh()
    const made = await fc.create({ sandboxId: "ot0", name: "ot0", image, bootstrap: "true", env })
    expect(made).toEqual({ handle: "sbx-ot0" })
    await until(() => registry().vms["sbx-ot0"].state === "running")
    expect(registry().vms["sbx-ot0"].state).toBe("running")
    const fork = await fc.fork({ handle: "sbx-ot0" })
    expect(fork).not.toHaveProperty("asyncTraceId")
    await until(() => registry().templates[fork.ref]?.state === "ready")
    expect(await fc.pause({ handle: "sbx-ot0" })).toEqual({})
    await until(() => registry().vms["sbx-ot0"].state === "stopped")
    expect(registry().vms["sbx-ot0"].snapshot.loadable).toBe(true)
  })

  describe("with an SDK loaded by the host", () => {
    const exporter = new InMemorySpanExporter()
    const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
    beforeAll(() => {
      context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable())
      trace.setGlobalTracerProvider(provider)
    })
    afterAll(() => {
      trace.disable()
      context.disable()
    })
    beforeEach(() => exporter.reset())

    const spans = () => exporter.getFinishedSpans()
    const one = (name: string) => {
      const found = spans().filter((s) => s.name === name)
      expect(found, name).toHaveLength(1)
      return found[0]!
    }
    const idOf = (s: ReadableSpan) => s.spanContext().spanId
    const traceOf = (s: ReadableSpan) => s.spanContext().traceId
    /** Every span under `s`, by name. */
    const under = (s: ReadableSpan): string[] => spans().filter((c) => c.parentSpanContext?.spanId === idOf(s)).flatMap((c) => [c.name, ...under(c)])
    /** The host's own span around a call, as the daemon's `node.<op>` would be. */
    const asCaller = <T>(name: string, fn: () => Promise<T>) =>
      trace.getTracer("host").startActiveSpan(name, async (span) => {
        try {
          return await fn()
        } finally {
          span.end()
        }
      })

    it("create: its synchronous part under the caller's span; the boot, a root of its own linked to it, whose trace id is in the answer", async () => {
      fresh()
      const made = await asCaller("node.create", () => fc.create({ sandboxId: "ot1", name: "ot1", image, bootstrap: "true", env }))
      await until(() => spans().some((s) => s.name === "sandbox.boot"))
      expect(registry().vms["sbx-ot1"].state).toBe("running")

      const node = one("node.create")
      const create = one("engine.create")
      expect(create.parentSpanContext?.spanId).toBe(idOf(node))
      expect(traceOf(create)).toBe(traceOf(node))
      expect(create.attributes).toMatchObject({ "sandbox.id": "ot1", "sandbox.handle": "sbx-ot1", "sandbox.image": image })
      // What it waits for before answering: the host, the pool, the memory, the registry.
      expect(under(create)).toEqual(expect.arrayContaining(["engine.ensure_host", "engine.pool_room", "zfs get", "engine.memory_room", "registry.save"]))
      expect(under(create)).not.toContain("vmm.boot")

      const boot = one("sandbox.boot")
      expect(boot.parentSpanContext).toBeUndefined()
      expect(boot.kind).toBe(SpanKind.CONSUMER)
      expect(traceOf(boot)).not.toBe(traceOf(node))
      expect(made).toEqual({ handle: "sbx-ot1", asyncTraceId: traceOf(boot) })
      expect(create.attributes).toMatchObject({ "async.trace_id": traceOf(boot), "async.span_id": idOf(boot) })
      expect(boot.links).toEqual([{ context: create.spanContext(), attributes: { "spunto.link": "triggered_by" } }])
      expect(boot.attributes).toMatchObject({ "sandbox.id": "ot1", "sandbox.size": "small", "sandbox.source": "image", "async.outcome": "running" })
      // Every step of the boot in its own trace, none in the caller's.
      expect(under(boot)).toEqual(expect.arrayContaining(["engine.source", "image.ensure", "image.resolve", "zfs clone", "vmm.boot", "vmm.spawn", "network.ensure", "jail.make", "systemd-run", "firecracker PUT /boot-source", "firecracker PUT /actions", "registry.save"]))
      expect(spans().filter((s) => s.name === "vmm.boot").every((s) => traceOf(s) === traceOf(boot))).toBe(true)
      expect(boot.events.map((e) => e.name)).toEqual(expect.arrayContaining(["creating disks", "booting"]))
      // A probe that answers no (an interface not there yet) is not an error of the trace.
      const probes = spans().filter((s) => s.attributes["error.type"])
      expect(probes.length).toBeGreaterThan(0)
      expect(probes.every((s) => s.status.code === SpanStatusCode.UNSET)).toBe(true)
      // `zfs` spans say what they ran; a script's text is never on a span.
      expect(spans().find((s) => s.name === "zfs clone")!.attributes["process.command_args"]).toEqual(["zfs", "clone", `default/spunto/images/${_test.imageIdOf(image)}@ready`, "default/spunto/vms/sbx-ot1-root"])
    })

    it("pause, then start: the RAM written in a trace of its own, the load in the caller's", async () => {
      const handle = "sbx-ot1"
      const paused = await asCaller("node.pause", () => fc.pause({ handle }))
      await until(() => spans().some((s) => s.name === "sandbox.pause"))
      const pause = one("engine.pause")
      const root = one("sandbox.pause")
      expect(paused).toEqual({ asyncTraceId: traceOf(root) })
      expect(root.parentSpanContext).toBeUndefined()
      expect(root.links[0]).toMatchObject({ context: pause.spanContext(), attributes: { "spunto.link": "triggered_by" } })
      expect(root.attributes["async.outcome"]).toBe("paused")
      expect(under(root)).toEqual(expect.arrayContaining(["vmm.save_ram", "memory.prepare_base", "firecracker PATCH /vm", "firecracker PUT /snapshot/create", "memory.merge", "vmm.stop"]))
      expect(under(pause)).not.toContain("vmm.save_ram")

      exporter.reset()
      expect(await asCaller("node.start", () => fc.start({ handle }))).toBeUndefined()
      const start = one("engine.start")
      expect(start.parentSpanContext?.spanId).toBe(idOf(one("node.start")))
      expect(start.attributes["sandbox.start.how"]).toBe("RAM loaded")
      expect(under(start)).toEqual(expect.arrayContaining(["engine.memory_room", "vmm.load", "firecracker PUT /snapshot/load"]))
      // Done before the answer: no trace of its own.
      expect(spans().filter((s) => s.name.startsWith("sandbox."))).toEqual([])
    })

    it("fork: the source's pause in the caller's trace, the copy's memory in `sandbox.fork`", async () => {
      const handle = "sbx-ot1"
      const forked = await asCaller("node.fork", () => fc.fork({ handle }))
      await until(() => spans().some((s) => s.name === "sandbox.fork"))
      const fork = one("engine.fork")
      const root = one("sandbox.fork")
      expect(forked.asyncTraceId).toBe(traceOf(root))
      expect(under(fork)).toEqual(expect.arrayContaining(["vmm.freeze", "firecracker PUT /snapshot/create", "zfs snapshot"]))
      expect(root.links[0]?.context.spanId).toBe(idOf(fork))
      expect(root.attributes).toMatchObject({ "sandbox.template.ref": forked.ref, "sandbox.template.kind": "fork", "async.outcome": "ready" })
      expect(under(root)).toEqual(expect.arrayContaining(["memory.merge", "zfs clone", "zpool sync"]))
      expect(registry().templates[forked.ref].asyncTraceId).toBeUndefined()
    })

    it("stop: the clean shutdown in `sandbox.stop`, ended `stopped`", async () => {
      const stopped = await asCaller("node.stop", () => fc.stop({ handle: "sbx-ot1" }))
      await until(() => spans().some((s) => s.name === "sandbox.stop"))
      const root = one("sandbox.stop")
      expect(stopped).toEqual({ asyncTraceId: traceOf(root) })
      expect(root.links[0]?.context.spanId).toBe(idOf(one("engine.stop")))
      expect(root.attributes["async.outcome"]).toBe("stopped")
      expect(under(root)).toEqual(expect.arrayContaining(["vmm.clean_shutdown", "firecracker PUT /actions", "vmm.wait_exit"]))
      // Waiting for the guest to power off is one span, not one per look at its unit.
      expect(under(one("vmm.wait_exit"))).toEqual([])
      // Stopped already: nothing goes on after the answer, no trace id.
      expect(await fc.stop({ handle: "sbx-ot1" })).toEqual({})
    })

    it("a private image: `image.private` on its spans, its credentials on none", async () => {
      const ref = "ghcr.io/acme/app:1"
      const auth = { registry: "ghcr.io", username: "acme-bot", password: "ghp_never-in-a-span" }
      host.privateImages.set(ref, { digest: `sha256:${"d".repeat(64)}`, logins: [`${auth.username}:${auth.password}`] })
      host.slowUnpacker = true
      await asCaller("node.create", () => fc.create({ sandboxId: "ot9", name: "ot9", image: ref, bootstrap: "true", env, registryAuth: auth }))
      await until(() => {
        for (const u of host.active) if (u.includes("-unpack-")) host.active.delete(u)
        return spans().some((s) => s.name === "sandbox.boot")
      })
      host.slowUnpacker = false
      expect(registry().vms["sbx-ot9"].state).toBe("running")
      expect(one("image.ensure").attributes["image.private"]).toBe(true)
      const all = JSON.stringify(spans().map((s) => ({ name: s.name, attributes: s.attributes, events: s.events, status: s.status })))
      expect(all).not.toContain(auth.password)
      expect(all).not.toContain(Buffer.from(`${auth.username}:${auth.password}`).toString("base64"))
    })

    it("errors: the code on the operation's span; `describe` and `list`, polled, make no span", async () => {
      await expect(asCaller("node.start", () => fc.start({ handle: "sbx-nope" }))).rejects.toThrow(/no such sandbox/)
      const start = one("engine.start")
      expect(start.status).toMatchObject({ code: SpanStatusCode.ERROR, message: "no such sandbox sbx-nope" })
      expect(start.attributes["error.type"]).toBe("not_found")

      exporter.reset()
      await asCaller("node.describe", async () => {
        await fc.describe({ handle: "sbx-ot1" })
        await fc.list()
        await fc.templateStatus({ ref: "nope" })
      })
      expect(spans().map((s) => s.name)).toEqual(["node.describe"])
    })
  })
})

describe("waiting for the device of a new disk", () => {
  it("20 s on busy disks is waited for and said, never is an error after 30 s", async () => {
    const { waitDev, dev } = await import("../src/engine/zfs")
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    vi.useFakeTimers()
    try {
      const late = waitDev("late-disk")
      await vi.advanceTimersByTimeAsync(20_000)
      mkdirSync(dirname(dev("late-disk")), { recursive: true })
      writeFileSync(dev("late-disk"), "")
      await vi.advanceTimersByTimeAsync(100)
      await expect(late).resolves.toBeUndefined()
      expect(warn.mock.calls.map((c) => String(c[0]))).toEqual([expect.stringMatching(/late-disk took 20\.\d s to appear/)])
      const never = expect(waitDev("no-disk")).rejects.toThrow(/no-disk did not appear in 30 s/)
      await vi.advanceTimersByTimeAsync(30_100)
      await never
    } finally {
      vi.useRealTimers()
      warn.mockRestore()
      rmSync(dev("late-disk"), { force: true })
    }
  })
})

describe("Firecracker backend — pruning the pool", () => {
  const img = (n: number, extra = {}) => ({ id: `i${n}`, image: `host:5000/repo/app@sha256:${String(n).repeat(64)}`, state: "ready", createdAt: `2026-12-0${n}T00:00:00Z`, ...extra })
  const build = (n: number, extra = {}) => ({ ref: `bld-${n}`, buildId: `${n}`, image: "repo/app:latest", size: "small", net: 0, state: "ready", phase: "ready", pre: "", post: "", createdAt: `2026-11-0${n}T00:00:00Z`, ...extra })
  const seed = (images: object[], builds: object[]) => {
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: {}, templates: {}, images: Object.fromEntries(images.map((i: any) => [i.id, i])), builds: Object.fromEntries(builds.map((b: any) => [b.ref, b])) }))
    _test.restart()
  }
  const destroyed = () => host.commands.filter((c) => c.startsWith("zfs destroy"))

  it("keeps the 3 newest images of a repository and any with clones, never promoting", async () => {
    const { pruneImages } = await import("../src/engine/prune")
    const { reg } = await import("../src/engine/registry")
    seed([1, 2, 3, 4, 5, 6].map((n) => img(n)), [])
    host.snapClones.set("default/spunto/images/i2", "default/spunto/vms/x-root\n")
    host.commands.length = 0
    expect(await pruneImages()).toEqual(["i3", "i1"])
    expect(destroyed()).toEqual(["zfs destroy -r default/spunto/images/i3", "zfs destroy -r default/spunto/images/i1"])
    expect(host.commands.some((c) => c.startsWith("zfs promote"))).toBe(false)
    expect(Object.keys(reg().images).sort()).toEqual(["i2", "i4", "i5", "i6"])
    host.snapClones.clear()
  })

  it("two at once: each image is destroyed once", async () => {
    const { pruneImages } = await import("../src/engine/prune")
    seed([1, 2, 3, 4, 5].map((n) => img(n)), [])
    host.commands.length = 0
    expect(await Promise.all([pruneImages(), pruneImages()])).toEqual([["i2", "i1"], []])
    expect(destroyed()).toEqual(["zfs destroy -r default/spunto/images/i2", "zfs destroy -r default/spunto/images/i1"])
  })

  it("groups digests by repository (registry port apart) and keeps private ones separate", async () => {
    const { repoOf, pruneImages } = await import("../src/engine/prune")
    expect(repoOf("host:5000/x/runner:v1@sha256:" + "a".repeat(64))).toBe("host:5000/x/runner")
    expect(repoOf("host:5000/x")).toBe("host:5000/x")
    seed([1, 2, 3, 4, 5].map((n) => img(n)).concat(img(6, { private: true }) as any), [])
    expect(await pruneImages()).toEqual(["i2", "i1"])
  })

  it("forgets an image whose disk is gone, and keeps one whose destroy failed", async () => {
    const { pruneImages } = await import("../src/engine/prune")
    const { reg } = await import("../src/engine/registry")
    seed([1, 2, 3, 4, 5].map((n) => img(n)), [])
    host.missing.add("default/spunto/images/i1")
    host.failing = /zfs destroy -r default\/spunto\/images\/i2/
    try {
      expect(await pruneImages()).toEqual(["i1"])
    } finally {
      host.failing = null
      host.missing.delete("default/spunto/images/i1")
    }
    expect(Object.keys(reg().images).sort()).toEqual(["i2", "i3", "i4", "i5"])
  })

  it("says what it would destroy and destroys nothing in a dry run", async () => {
    const { pruneImages, pruneBuilds } = await import("../src/engine/prune")
    const { reg } = await import("../src/engine/registry")
    seed([1, 2, 3, 4].map((n) => img(n)), [1, 2, 3, 4, 5, 6, 7].map((n) => build(n)))
    process.env.SPUNTO_FC_PRUNE_DRY_RUN = "1"
    host.commands.length = 0
    try {
      expect(await pruneImages()).toEqual(["i1"])
      expect(await pruneBuilds()).toEqual(["bld-2", "bld-1"])
    } finally {
      delete process.env.SPUNTO_FC_PRUNE_DRY_RUN
    }
    expect(destroyed()).toEqual([])
    expect(Object.keys(reg().images)).toHaveLength(4)
    expect(Object.keys(reg().builds)).toHaveLength(7)
  })

  it("prunes old builds beyond the newest 5, with their scratch disk, unless young or cloned", async () => {
    const { pruneBuilds } = await import("../src/engine/prune")
    const { reg } = await import("../src/engine/registry")
    seed([], [1, 2, 3, 4, 5, 6, 7].map((n) => build(n)).concat(build(8, { createdAt: new Date().toISOString() }) as any))
    host.snapClones.set("default/spunto/builds/bld-1", "default/spunto/vms/y-root\n")
    host.commands.length = 0
    expect(await pruneBuilds()).toEqual(["bld-3", "bld-2"])
    expect(destroyed()).toEqual(["zfs destroy -r default/spunto/builds/bld-3", "zfs destroy -r default/spunto/builds/bld-3-ws", "zfs destroy -r default/spunto/builds/bld-2", "zfs destroy -r default/spunto/builds/bld-2-ws"])
    expect(reg().builds["bld-2"]).toBeUndefined()
    expect(reg().builds["bld-1"]).toBeDefined()
    host.snapClones.clear()
  })

  describe("builds nothing uses", () => {
    const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString()
    const today = () => new Date().toISOString().slice(0, 10)

    it("go after 30 days, the newest of their base image too, and no image with them", async () => {
      const { pruneUnusedBuilds } = await import("../src/engine/prune")
      const { reg } = await import("../src/engine/registry")
      seed([img(1)], [build(1, { usedAt: ago(31) }), build(2, { usedAt: ago(29) }), build(3, { usedAt: ago(31), state: "failed" })])
      host.commands.length = 0
      expect(await pruneUnusedBuilds()).toEqual(["bld-1"])
      expect(destroyed()).toEqual(["zfs destroy -r default/spunto/builds/bld-1", "zfs destroy -r default/spunto/builds/bld-1-ws"])
      expect(Object.keys(reg().builds)).toEqual(["bld-2", "bld-3"])
      expect(Object.keys(reg().images)).toEqual(["i1"])
    })

    it("stay with clones, and count from the last clone gone", async () => {
      const { pruneUnusedBuilds } = await import("../src/engine/prune")
      const { reg } = await import("../src/engine/registry")
      seed([], [build(1, { usedAt: ago(90) })])
      host.snapClones.set("default/spunto/builds/bld-1", "default/spunto/vms/y-root\n")
      host.commands.length = 0
      try {
        expect(await pruneUnusedBuilds()).toEqual([])
      } finally {
        host.snapClones.clear()
      }
      expect(reg().builds["bld-1"]!.usedAt!.slice(0, 10)).toBe(today())
      expect(await pruneUnusedBuilds()).toEqual([])
      expect(destroyed()).toEqual([])
    })

    it("count from the first look when their last use is not known", async () => {
      const { pruneUnusedBuilds } = await import("../src/engine/prune")
      const { reg } = await import("../src/engine/registry")
      seed([], [build(1)])
      host.commands.length = 0
      expect(await pruneUnusedBuilds()).toEqual([])
      expect(reg().builds["bld-1"]!.usedAt!.slice(0, 10)).toBe(today())
      expect(destroyed()).toEqual([])
    })

    it("are used by a box made from them, up to the moment of the destroy", async () => {
      const { pruneUnusedBuilds } = await import("../src/engine/prune")
      const { sourceOf } = await import("../src/engine/lifecycle")
      const { reg } = await import("../src/engine/registry")
      seed([], [build(1, { usedAt: ago(31) })])
      host.commands.length = 0
      // The pruning is already asking ZFS about it when the create comes.
      const pruning = pruneUnusedBuilds()
      const source = sourceOf("bld-1")
      expect(await pruning).toEqual([])
      expect((await source).build?.ref).toBe("bld-1")
      expect(reg().builds["bld-1"]!.usedAt!.slice(0, 10)).toBe(today())
      expect(destroyed()).toEqual([])
    })

    it("stay for good with 0 or a value that is no number", async () => {
      const { pruneUnusedBuilds } = await import("../src/engine/prune")
      seed([], [build(1, { usedAt: ago(400) })])
      for (const days of [0, -1, NaN]) expect(await pruneUnusedBuilds(days)).toEqual([])
    })

    it("are listed by a dry run, those to come with their day, and none goes", async () => {
      const { pruneUnusedBuilds } = await import("../src/engine/prune")
      const { reg } = await import("../src/engine/registry")
      seed([], [build(1, { usedAt: ago(31), bytes: 2 * 1024 ** 3 }), build(2, { usedAt: ago(10) })])
      const log = vi.spyOn(console, "log").mockImplementation(() => {})
      process.env.SPUNTO_FC_PRUNE_DRY_RUN = "1"
      host.commands.length = 0
      let said: string[] = []
      try {
        expect(await pruneUnusedBuilds()).toEqual(["bld-1"])
      } finally {
        delete process.env.SPUNTO_FC_PRUNE_DRY_RUN
        said = log.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("dry run"))
        log.mockRestore()
      }
      expect(said).toEqual([
        `[firecracker] prune (dry run): would destroy build bld-1 (repo/app:latest, 2.0 GB), not used since ${ago(31).slice(0, 10)}`,
        `[firecracker] prune (dry run): build bld-2 (repo/app:latest) would go on ${ago(-20).slice(0, 10)}, unless used before`,
      ])
      expect(destroyed()).toEqual([])
      expect(Object.keys(reg().builds)).toHaveLength(2)
    })
  })

  describe("images nothing uses", () => {
    const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString()
    const today = () => new Date().toISOString().slice(0, 10)
    const logged = async (fn: () => Promise<unknown>) => {
      const log = vi.spyOn(console, "log").mockImplementation(() => {})
      try {
        await fn()
        return log.mock.calls.map((c) => String(c[0]))
      } finally {
        log.mockRestore()
      }
    }

    it("go after 30 days, the only one of their repository too, and say which, how big and last used when", async () => {
      const { pruneUnusedImages } = await import("../src/engine/prune")
      const { reg } = await import("../src/engine/registry")
      seed([img(1, { usedAt: ago(31), image: "ghcr.io/x/alone:latest", bytes: 2 * 1024 ** 3 }), img(2, { usedAt: ago(29) }), img(3, { usedAt: ago(31), state: "error" })], [build(1)])
      host.commands.length = 0
      const said = await logged(async () => expect(await pruneUnusedImages()).toEqual(["i1"]))
      expect(said).toEqual([`[firecracker] image i1 (ghcr.io/x/alone:latest, 2.0 GB) pruned: not used since ${ago(31).slice(0, 10)} (30 days or more), no clones`])
      expect(destroyed()).toEqual(["zfs destroy -r default/spunto/images/i1"])
      expect(Object.keys(reg().images)).toEqual(["i2", "i3"])
      expect(Object.keys(reg().builds)).toEqual(["bld-1"])
    })

    it("stay with a clone however old they are, and count from the last clone gone", async () => {
      const { pruneUnusedImages } = await import("../src/engine/prune")
      const { reg } = await import("../src/engine/registry")
      seed([img(1, { usedAt: ago(400) })], [])
      host.snapClones.set("default/spunto/images/i1", "default/spunto/vms/y-root\n")
      host.commands.length = 0
      try {
        expect(await pruneUnusedImages()).toEqual([])
        // Seen in use today; made old again, the clone still protects it.
        expect(reg().images.i1!.usedAt!.slice(0, 10)).toBe(today())
        reg().images.i1!.usedAt = ago(31)
        expect(await pruneUnusedImages()).toEqual([])
      } finally {
        host.snapClones.clear()
      }
      expect(await pruneUnusedImages()).toEqual([])
      expect(host.commands.some((c) => c.startsWith("zfs destroy") || c.startsWith("zfs promote"))).toBe(false)
    })

    it("count from the first look when their last use is not known, however old the image", async () => {
      const { pruneUnusedImages } = await import("../src/engine/prune")
      const { reg } = await import("../src/engine/registry")
      seed([img(1, { createdAt: "2025-01-01T00:00:00Z" })], [])
      host.commands.length = 0
      expect(await pruneUnusedImages()).toEqual([])
      expect(reg().images.i1!.usedAt!.slice(0, 10)).toBe(today())
      expect(destroyed()).toEqual([])
    })

    it("are used by a box or a build made from them, up to the moment of the destroy", async () => {
      const { pruneUnusedImages } = await import("../src/engine/prune")
      const { ensureImage } = await import("../src/engine/images")
      const { reg } = await import("../src/engine/registry")
      const ref = img(1).image
      const id = _test.imageIdOf(ref)
      seed([img(1, { id, usedAt: ago(31) })], [])
      host.commands.length = 0
      // The pruning is already asking ZFS about it when the create comes.
      const pruning = pruneUnusedImages()
      const ensured = ensureImage(ref, () => {})
      expect(await pruning).toEqual([])
      expect(await ensured).toBe(id)
      expect(reg().images[id]!.usedAt!.slice(0, 10)).toBe(today())
      expect(destroyed()).toEqual([])
    })

    it("wanted while they are being destroyed: unpacked again after, never cloned from under it", async () => {
      const { pruneUnusedImages } = await import("../src/engine/prune")
      const { ensureImage, leaving } = await import("../src/engine/images")
      const { reg } = await import("../src/engine/registry")
      const ref = img(1).image
      const id = _test.imageIdOf(ref)
      seed([img(1, { id, usedAt: ago(31) })], [])
      host.commands.length = 0
      host.slowUnpacker = true
      let open = () => {}
      host.destroyGate = { match: `images/${id}`, open: new Promise<void>((r) => (open = r)) }
      try {
        const pruning = pruneUnusedImages()
        await until(() => destroyed().length === 1)
        let done = false
        const ensured = ensureImage(ref, () => {}).finally(() => (done = true))
        await new Promise((r) => setTimeout(r, 30))
        expect(done).toBe(false)
        expect(host.commands.some((c) => c.startsWith("zfs create"))).toBe(false)
        host.destroyGate = null
        open()
        expect(await pruning).toEqual([id])
        await until(() => {
          for (const u of host.active) if (u.includes("-unpack-")) host.active.delete(u)
          return done
        })
        expect(await ensured).toBe(id)
      } finally {
        open()
        host.destroyGate = null
        host.slowUnpacker = false
      }
      expect(host.commands.some((c) => c.startsWith("zfs create") && c.endsWith(`images/${id}`))).toBe(true)
      expect(reg().images[id]).toMatchObject({ state: "ready" })
      expect(reg().images[id]!.usedAt!.slice(0, 10)).toBe(today())
      expect(leaving.size).toBe(0)
    })

    it("stay registered when their destroy fails, and stay for good with 0", async () => {
      const { pruneUnusedImages } = await import("../src/engine/prune")
      const { leaving } = await import("../src/engine/images")
      const { reg } = await import("../src/engine/registry")
      seed([img(1, { usedAt: ago(400) })], [])
      for (const days of [0, -1, NaN]) expect(await pruneUnusedImages(days)).toEqual([])
      host.failing = /zfs destroy -r default\/spunto\/images\/i1/
      try {
        expect(await pruneUnusedImages()).toEqual([])
      } finally {
        host.failing = null
      }
      expect(Object.keys(reg().images)).toEqual(["i1"])
      expect(leaving.size).toBe(0)
    })

    // As on a real host: images and builds whose disks were taken by hand, still in the registry.
    it.each([["no date", undefined], ["2 days", 2], ["31 days", 31]])("and builds with no disk left are forgotten at once, one line each: %s", async (_, days) => {
      const { pruneUnusedImages, pruneUnusedBuilds } = await import("../src/engine/prune")
      const { reg } = await import("../src/engine/registry")
      const usedAt = days === undefined ? {} : { usedAt: ago(days) }
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
      const gone = ["default/spunto/images/i1", "default/spunto/builds/bld-1", "default/spunto/builds/bld-1-ws"]
      for (const d of gone) host.missing.add(d)
      const both = async () => [...(await pruneUnusedImages()), ...(await pruneUnusedBuilds())]
      try {
        seed([img(1, usedAt), img(2, { usedAt: ago(2) })], [build(1, usedAt)])
        host.commands.length = 0
        process.env.SPUNTO_FC_PRUNE_DRY_RUN = "1"
        const dry = await logged(both)
        delete process.env.SPUNTO_FC_PRUNE_DRY_RUN
        expect(dry.filter((l) => l.includes("no disk left"))).toEqual([
          `[firecracker] prune: image i1 (${img(1).image}) has no disk left (dry run: would forget it)`,
          "[firecracker] prune: build bld-1 (repo/app:latest) has no disk left (dry run: would forget it)",
        ])
        expect(Object.keys(reg().images)).toEqual(["i1", "i2"])
        expect(Object.keys(reg().builds)).toEqual(["bld-1"])
        const said = await logged(both)
        expect(said).toEqual([
          `[firecracker] prune: image i1 (${img(1).image}) has no disk left: forgotten`,
          "[firecracker] prune: build bld-1 (repo/app:latest) has no disk left: forgotten",
        ])
        expect(Object.keys(reg().images)).toEqual(["i2"])
        expect(Object.keys(reg().builds)).toEqual([])
        expect(await logged(both)).toEqual([])
        expect(warn).not.toHaveBeenCalled()
        expect(destroyed()).toEqual([])
      } finally {
        delete process.env.SPUNTO_FC_PRUNE_DRY_RUN
        for (const d of gone) host.missing.delete(d)
        warn.mockRestore()
      }
    })

    it("with no disk left stay while something works on them, or asks for them meanwhile", async () => {
      const { pruneUnusedImages, pruneUnusedBuilds } = await import("../src/engine/prune")
      const { imageJobs } = await import("../src/engine/images")
      const { buildRuns } = await import("../src/engine/builds")
      const { reg } = await import("../src/engine/registry")
      const gone = ["default/spunto/images/i1", "default/spunto/images/i2", "default/spunto/builds/bld-1", "default/spunto/builds/bld-1-ws"]
      for (const d of gone) host.missing.add(d)
      try {
        seed([img(1), img(2)], [build(1)])
        imageJobs.set("i1", Promise.resolve("i1"))
        const images = pruneUnusedImages()
        const builds = pruneUnusedBuilds()
        // Both have asked ZFS already: a build starts, a create marks its use.
        buildRuns.set("bld-1", Promise.resolve())
        reg().images.i2!.usedAt = new Date().toISOString()
        expect(await images).toEqual([])
        expect(await builds).toEqual([])
      } finally {
        imageJobs.delete("i1")
        buildRuns.delete("bld-1")
        for (const d of gone) host.missing.delete(d)
      }
      expect(Object.keys(reg().images)).toEqual(["i1", "i2"])
      expect(Object.keys(reg().builds)).toEqual(["bld-1"])
    })

    it("are never forgotten because zfs failed for another reason", async () => {
      const { pruneImages, pruneUnusedImages, pruneUnusedBuilds } = await import("../src/engine/prune")
      const { reg } = await import("../src/engine/registry")
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
      seed([1, 2, 3, 4].map((n) => img(n, { usedAt: ago(31) })), [build(1, { usedAt: ago(31) })])
      host.commands.length = 0
      host.failing = /zfs list/
      try {
        expect([...(await pruneImages()), ...(await pruneUnusedImages()), ...(await pruneUnusedBuilds())]).toEqual([])
        expect(warn).toHaveBeenCalled()
      } finally {
        host.failing = null
        warn.mockRestore()
      }
      expect(Object.keys(reg().images)).toHaveLength(4)
      expect(Object.keys(reg().builds)).toHaveLength(1)
      expect(destroyed()).toEqual([])
    })

    it("are listed by a dry run, those to come with their day, and none goes", async () => {
      const { pruneUnusedImages } = await import("../src/engine/prune")
      const { reg } = await import("../src/engine/registry")
      seed([img(1, { usedAt: ago(31) }), img(2, { usedAt: ago(10) })], [])
      process.env.SPUNTO_FC_PRUNE_DRY_RUN = "1"
      host.commands.length = 0
      let said: string[] = []
      try {
        said = await logged(async () => expect(await pruneUnusedImages()).toEqual(["i1"]))
      } finally {
        delete process.env.SPUNTO_FC_PRUNE_DRY_RUN
      }
      expect(said).toEqual([
        `[firecracker] prune (dry run): would destroy image i1 (${img(1).image}), not used since ${ago(31).slice(0, 10)}`,
        `[firecracker] prune (dry run): image i2 (${img(2).image}) would go on ${ago(-20).slice(0, 10)}, unless used before`,
      ])
      expect(destroyed()).toEqual([])
      expect(Object.keys(reg().images)).toHaveLength(2)
    })

    it("run in the pruning of every ten minutes", async () => {
      const { pruneDisks } = await import("../src/engine/prune")
      const { reg } = await import("../src/engine/registry")
      seed([img(1, { usedAt: ago(31) })], [])
      await pruneDisks()
      expect(Object.keys(reg().images)).toEqual([])
    })
  })

  it("reserves 5 % of the pool for a new box, 5 GB for a grow, not only on 5 GB", async () => {
    const { poolReserve } = await import("../src/engine/zfs")
    const GIB = 1024 ** 3
    host.poolFree = 30 * GIB
    host.poolUsed = 346 * GIB
    expect(await poolReserve()).toBe(18.8 * GIB)
    expect(await poolReserve(false)).toBe(5 * GIB)
    host.poolUsed = 0
    host.poolFree = 500 * GIB
  })
})

describe("Firecracker backend — discard", () => {
  it("sends discard only to a Firecracker that knows it (1.17), and never when turned off", async () => {
    const { supportsDiscard, resetDiscard } = await import("../src/engine/vmm")
    try {
      host.fcVersion = "Firecracker v1.14.1"
      resetDiscard()
      expect(await supportsDiscard()).toBe(false)
      host.fcVersion = "Firecracker v1.17.0"
      resetDiscard()
      expect(await supportsDiscard()).toBe(true)
      process.env.SPUNTO_FC_DISCARD = "0"
      resetDiscard()
      expect(await supportsDiscard()).toBe(false)
    } finally {
      delete process.env.SPUNTO_FC_DISCARD
      host.fcVersion = "Firecracker v1.17.0"
      resetDiscard()
    }
  })
})

describe("Firecracker backend — pool low alert", () => {
  it("warns below twice the reserve, not above", async () => {
    const { warnIfPoolLow } = await import("../src/engine/prune")
    const GIB = 1024 ** 3
    host.poolFree = 8 * GIB
    expect(await warnIfPoolLow()).toBe(true)
    host.poolFree = 11 * GIB
    expect(await warnIfPoolLow()).toBe(false)
    host.poolFree = 500 * GIB
  })
})

describe("Firecracker backend — RAM of old user templates", () => {
  const tpl = (ref: string, days: number, extra = {}) => ({ ref, handle: `sbx-${ref}`, size: "small", kind: "user", state: "ready", vmstate: `/m/${ref}/vmstate`, mem: `/m/${ref}/mem`, createdAt: new Date(Date.now() - days * 86_400_000).toISOString(), ...extra })
  it("turns the model's RAM into a disks template after N days, never one with clones, young or a prebuild", async () => {
    const { pruneUserRam } = await import("../src/engine/prune")
    const { reg } = await import("../src/engine/registry")
    const all = [tpl("usr-old", 3), tpl("usr-young", 1), tpl("usr-cloned", 5), tpl("tpl-pre", 9, { kind: "prebuild" })]
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: {}, templates: Object.fromEntries(all.map((t) => [t.ref, t])), images: {}, builds: {} }))
    _test.restart()
    for (const r of ["usr-old", "usr-young", "usr-cloned"]) mkdirSync(`${STATE}/mem/${r}`, { recursive: true })
    host.snapClones.set("default/spunto/mem/usr-cloned", "default/spunto/mem/sbx-x\n")
    host.commands.length = 0
    expect(await pruneUserRam()).toEqual(["usr-old"])
    expect(reg().templates["usr-old"]).toMatchObject({ kind: "disks", vmstate: "", mem: "" })
    expect(reg().templates["usr-cloned"]!.kind).toBe("user")
    expect(host.commands.filter((c) => c.startsWith("zfs destroy"))).toEqual(["zfs destroy -r default/spunto/mem/usr-old", "zfs destroy default/spunto/mem/sbx-usr-old@usr-old"])
    host.snapClones.clear()
  })
})

describe("Firecracker backend — pruning jobs are independent", () => {
  it("still drops old RAM when the image pruning throws, and clears the RAM path of a template in error", async () => {
    const { pruneDisks } = await import("../src/engine/prune")
    const { reg } = await import("../src/engine/registry")
    const old = { ref: "usr-iso", handle: "sbx-usr-iso", size: "small", kind: "user", state: "ready", vmstate: "/m/v", mem: "/m/m", createdAt: new Date(Date.now() - 5 * 86_400_000).toISOString() }
    const bad = { ...old, ref: "usr-bad", state: "error", kind: "user" }
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: {}, templates: { "usr-iso": old, "usr-bad": bad }, images: { i1: { id: "i1", image: "r/a", state: "ready", createdAt: "2026-01-01T00:00:00Z" } }, builds: {} }))
    _test.restart()
    mkdirSync(`${STATE}/mem/usr-iso`, { recursive: true })
    reg().images = null as any // pruneImages throws on it
    await pruneDisks()
    expect(reg().templates["usr-iso"]).toMatchObject({ kind: "disks", mem: "" })
    expect(reg().templates["usr-bad"]).toMatchObject({ state: "error", mem: "", vmstate: "" })
  })
})


describe("Firecracker backend — pool panic", () => {
  const GIB = 1024 ** 3
  const vmOf = (handle: string, state = "running") => ({ handle, sandboxId: `sbx_${handle}`, name: handle, size: "small", image: "i", net: 1, env: {}, bootstrap: "", state, createdAt: "t" })
  const seed = async (vms: any[]) => {
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: Object.fromEntries(vms.map((v) => [v.handle, v])), templates: {}, images: {}, builds: {} }))
    _test.restart()
    host.api.length = 0
    host.poolUsed = 500 * GIB
    for (const v of vms) host.active.add(`spunto-fc-${v.handle}`)
  }
  const states = () => host.api.filter((c) => c.path === "/vm").map((c) => c.body.state)
  const reset = async () => {
    delete process.env.SPUNTO_FC_PANIC_DRY_RUN
    host.poolUsed = 0
    host.poolFree = 500 * GIB
    ;(await import("../src/engine/panic")).resetPanicLog()
  }

  it("says what it would pause in a dry run, and pauses nothing", async () => {
    const { poolPanic } = await import("../src/engine/panic")
    await seed([vmOf("sbx-a"), vmOf("sbx-b", "stopped")])
    process.env.SPUNTO_FC_PANIC_DRY_RUN = "1"
    host.poolFree = 5 * GIB // 1 % of 505 GB
    try {
      expect((await poolPanic()).wouldPause).toEqual(["sbx-a"])
      expect(states()).toEqual([])
    } finally {
      await reset()
    }
  })

  it("pauses the running boxes under 2 %, resumes only above the reserve and after the minimum pause", async () => {
    const { poolPanic } = await import("../src/engine/panic")
    const { reg } = await import("../src/engine/registry")
    await seed([vmOf("sbx-a"), vmOf("sbx-b", "stopped")])
    try {
      host.poolFree = 5 * GIB
      const t0 = Date.now()
      expect((await poolPanic(t0)).paused).toEqual(["sbx-a"])
      expect(states()).toEqual(["Paused"])
      expect(reg().vms["sbx-a"]!.frozenAt).toBeTruthy()
      // above the reserve (25 GB) but too soon: still paused
      host.poolFree = 60 * GIB
      expect((await poolPanic(t0 + 60_000)).resumed).toEqual([])
      // late but still under the reserve: still paused
      host.poolFree = 15 * GIB
      expect((await poolPanic(t0 + 3_600_000)).resumed).toEqual([])
      host.poolFree = 60 * GIB
      expect((await poolPanic(t0 + 3_600_000)).resumed).toEqual(["sbx-a"])
      expect(states()).toEqual(["Paused", "Resumed"])
      expect(reg().vms["sbx-a"]!.frozenAt).toBeUndefined()
    } finally {
      await reset()
    }
  })

  it("says which boxes it holds: by name in the journal, `frozen` in describe, `state` still running", async () => {
    const { poolPanic } = await import("../src/engine/panic")
    await seed([{ ...vmOf("sbx-a"), name: "web" }, { ...vmOf("sbx-b"), name: "db" }])
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      expect(await fc.describe({ handle: "sbx-a" })).not.toHaveProperty("frozen")
      host.poolFree = 5 * GIB
      const t0 = Date.now()
      await poolPanic(t0)
      expect(await fc.describe({ handle: "sbx-a" })).toMatchObject({ state: "running", frozen: "pool_full", frozenAt: new Date(t0).toISOString(), detail: expect.stringContaining("resumes on its own") })
      // A start wakes nothing: it answers as for a box that runs.
      host.api.length = 0
      await fc.start({ handle: "sbx-a" })
      expect(host.api).toEqual([])
      expect(await fc.describe({ handle: "sbx-a" })).toHaveProperty("frozen")
      host.poolFree = 60 * GIB
      await poolPanic(t0 + 3_600_000)
      const after = await fc.describe({ handle: "sbx-a" })
      expect(after).toMatchObject({ state: "running", detail: "firecracker · small" })
      expect(after).not.toHaveProperty("frozen")
      expect(after).not.toHaveProperty("frozenAt")
      const said = warn.mock.calls.map((c) => String(c[0]))
      expect(said.filter((l) => l.includes("pausing 2 box(es): sbx-a (web), sbx-b (db)"))).toHaveLength(1)
      expect(said.filter((l) => l.includes("resumed sbx-a (web), sbx-b (db)"))).toHaveLength(1)
    } finally {
      warn.mockRestore()
      await reset()
    }
  })

  it("does nothing above 2 %", async () => {
    const { poolPanic } = await import("../src/engine/panic")
    await seed([vmOf("sbx-a")])
    host.poolFree = 20 * GIB
    try {
      expect(await poolPanic()).toEqual({ paused: [], resumed: [], wouldPause: [] })
    } finally {
      await reset()
    }
  })

  it("SPUNTO_FC_PANIC_RESUME_PCT: resumes above it, under the reserve, still after the minimum pause", async () => {
    const { poolPanic } = await import("../src/engine/panic")
    await seed([vmOf("sbx-a")])
    process.env.SPUNTO_FC_PANIC_RESUME_PCT = "3"
    try {
      const t0 = Date.now()
      host.poolFree = 5 * GIB
      expect((await poolPanic(t0)).paused).toEqual(["sbx-a"])
      host.poolFree = 14 * GIB // 2.7 %: above the panic, not above the resume
      expect((await poolPanic(t0 + 3_600_000)).resumed).toEqual([])
      host.poolFree = 20 * GIB // 3.8 %, under the reserve (5 %)
      expect((await poolPanic(t0 + 60_000)).resumed).toEqual([])
      expect((await poolPanic(t0 + 3_600_000)).resumed).toEqual(["sbx-a"])
    } finally {
      delete process.env.SPUNTO_FC_PANIC_RESUME_PCT
      await reset()
    }
  })

  it("pauses and resumes many boxes at once, 16 at most, and one that does not answer holds up none of the others", async () => {
    const { poolPanic } = await import("../src/engine/panic")
    const { reg } = await import("../src/engine/registry")
    const all = Array.from({ length: 40 }, (_, i) => `sbx-m${i}`)
    await seed(all.map((h) => vmOf(h)))
    let open = 0
    let most = 0
    let release = () => {}
    const stuck = new Promise<void>((r) => (release = r))
    host.onApi = async (vmm) => {
      most = Math.max(most, ++open)
      await (vmm === "sbx-m0" ? stuck : new Promise((r) => setTimeout(r, 5)))
      open--
    }
    const frozen = () => Object.values(reg().vms).filter((v) => v.frozenAt).length
    try {
      host.poolFree = 5 * GIB
      const t0 = Date.now()
      const pass = poolPanic(t0)
      await until(() => frozen() === 39)
      expect(frozen()).toBe(39)
      expect(reg().vms["sbx-m0"]!.frozenAt).toBeUndefined()
      release()
      expect((await pass).paused.sort()).toEqual([...all].sort())
      expect(most).toBe(16)
      // Each pause is on disk: a restart of the daemon resumes them all.
      expect(Object.values(registry().vms).filter((v: any) => v.frozenAt)).toHaveLength(40)
      most = 0
      host.poolFree = 60 * GIB
      expect((await poolPanic(t0 + 3_600_000)).resumed.sort()).toEqual([...all].sort())
      expect(most).toBe(16)
      expect(frozen()).toBe(0)
      expect(states().filter((s) => s === "Paused")).toHaveLength(40)
      expect(states().filter((s) => s === "Resumed")).toHaveLength(40)
    } finally {
      release()
      host.onApi = null
      await reset()
    }
  })

  it("a resume threshold is always above the panic's, and one that is no share of a pool is the reserve", async () => {
    const { panicResumePct } = await import("../src/engine/panic")
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      expect(panicResumePct("", 4)).toBeUndefined()
      expect(panicResumePct("6", 4)).toBe(6)
      expect(panicResumePct("4.5", 4)).toBe(4.5)
      expect(warn).not.toHaveBeenCalled()
      expect(panicResumePct("4", 4)).toBe(5)
      expect(panicResumePct("1", 4)).toBe(5)
      for (const bad of ["six", "100", "-1"]) expect(panicResumePct(bad, 4)).toBeUndefined()
      expect(warn).toHaveBeenCalledTimes(5)
      panicResumePct("1", 4)
      expect(warn).toHaveBeenCalledTimes(5) // said once
    } finally {
      warn.mockRestore()
    }
  })

  it("looks closely under the alert or while a box is paused, every 30 s otherwise", async () => {
    const { nextLookSec } = await import("../src/engine/panic")
    const kept = process.env.SPUNTO_FC_PANIC_WATCH_SEC
    delete process.env.SPUNTO_FC_PANIC_WATCH_SEC
    try {
      await seed([vmOf("sbx-a")])
      host.poolFree = 60 * GIB // 10.7 %
      expect(await nextLookSec()).toBe(30)
      host.poolFree = 39 * GIB // 7.2 %
      expect(await nextLookSec()).toBe(5)
      process.env.SPUNTO_FC_PANIC_WATCH_SEC = "2"
      expect(await nextLookSec()).toBe(2)
      for (const bad of ["0", "-3", "soon"]) {
        process.env.SPUNTO_FC_PANIC_WATCH_SEC = bad
        expect(await nextLookSec()).toBe(5)
      }
      await seed([{ ...vmOf("sbx-a"), frozenAt: new Date().toISOString() }])
      host.poolFree = 400 * GIB
      expect(await nextLookSec()).toBe(5)
    } finally {
      process.env.SPUNTO_FC_PANIC_WATCH_SEC = kept
      await reset()
    }
  })

  it("the watch never runs two looks at once, and goes on after one that fails", async () => {
    const { watchPool, stopPoolWatch } = await import("../src/engine/panic")
    const kept = process.env.SPUNTO_FC_PANIC_WATCH_SEC
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    let [looks, now, most] = [0, 0, 0]
    try {
      await seed([vmOf("sbx-a")])
      host.poolFree = 39 * GIB
      process.env.SPUNTO_FC_PANIC_WATCH_SEC = "0.005"
      stopPoolWatch()
      const look = async () => {
        most = Math.max(most, ++now)
        await new Promise((r) => setTimeout(r, 25)) // longer than the interval
        now--
        if (++looks === 2) throw new Error("zfs is stuck")
      }
      watchPool(look)
      watchPool(look) // asked again (the host set up again): still one watch
      await until(() => looks >= 5)
      expect(looks).toBeGreaterThanOrEqual(5)
      expect(most).toBe(1)
      expect(warn.mock.calls.flat().join()).toContain("poolPanic: zfs is stuck")
    } finally {
      stopPoolWatch()
      process.env.SPUNTO_FC_PANIC_WATCH_SEC = kept
      warn.mockRestore()
      await reset()
    }
  })

  // ── Two tiers ──
  const kindOf = (handle: string, kind?: string, more: object = {}) => ({ ...vmOf(handle), ...(kind ? { labels: { "cloud.kind": kind } } : {}), ...more })
  const buildOf = (ref: string, more: object = {}) => ({ ref, buildId: ref, image: "i", size: "small", net: 9, state: "running", phase: "running the recipe", pre: "", post: "", createdAt: "t", ...more })
  /** `<vmm> <state>` in order: who was paused and resumed. */
  const calls = () => host.api.filter((c) => c.path === "/vm").map((c) => `${c.jail!.split("/").at(-2)} ${c.body.state}`)
  const HOUR = 3_600_000
  const twoTiers = async (first: string, fn: (p: typeof import("../src/engine/panic")) => Promise<void>) => {
    process.env.SPUNTO_FC_PANIC_FIRST_POOL_FREE_PCT = first
    try {
      await fn(await import("../src/engine/panic"))
    } finally {
      delete process.env.SPUNTO_FC_PANIC_FIRST_POOL_FREE_PCT
      delete process.env.SPUNTO_FC_PANIC_FIRST_RESUME_PCT
      delete process.env.SPUNTO_FC_PANIC_RESUME_PCT
      host.onApi = null
      host.onSnapshot = null
      await reset()
    }
  }

  it("two tiers: sandboxes, jobs and builds first, the others (no label, a kind not known) at the panic only, each pause keeping its time", async () => {
    await twoTiers("4", async ({ poolPanic }) => {
      const { reg } = await import("../src/engine/registry")
      await seed([kindOf("sbx-db", "database"), kindOf("sbx-svc", "service"), kindOf("sbx-none"), kindOf("sbx-odd", "Sandbox!"), kindOf("sbx-s", "sandbox"), kindOf("sbx-j", "job"), kindOf("sbx-b", "build")])
      const t0 = Date.now()
      host.poolFree = 25 * GIB // 4.8 %
      expect((await poolPanic(t0)).paused).toEqual([])
      host.poolFree = 15 * GIB // 2.9 %: the first tier's
      expect((await poolPanic(t0)).paused.sort()).toEqual(["sbx-b", "sbx-j", "sbx-s"])
      expect((await poolPanic(t0 + 5_000)).paused).toEqual([])
      host.poolFree = 5 * GIB // 1 %: the panic, with boxes paused already
      expect((await poolPanic(t0 + 10_000)).paused.sort()).toEqual(["sbx-db", "sbx-none", "sbx-odd", "sbx-svc"])
      expect(reg().vms["sbx-s"]!.frozenAt).toBe(new Date(t0).toISOString())
      expect(reg().vms["sbx-db"]!.frozenAt).toBe(new Date(t0 + 10_000).toISOString())
    })
  })

  it("two tiers: both due at once, what can wait is paused first", async () => {
    await twoTiers("4", async ({ poolPanic }) => {
      await seed([...Array.from({ length: 20 }, (_, i) => kindOf(`sbx-p${i}`, "service")), kindOf("sbx-s", "sandbox"), kindOf("sbx-j", "job")])
      host.poolFree = 5 * GIB
      await poolPanic()
      expect(calls().slice(0, 2).sort()).toEqual(["sbx-j Paused", "sbx-s Paused"])
      expect(calls()).toHaveLength(22)
    })
  })

  it("without the first tier's variable the kinds change nothing, and builders are left alone", async () => {
    const { poolPanic } = await import("../src/engine/panic")
    const { reg } = await import("../src/engine/registry")
    await seed([kindOf("sbx-s", "sandbox"), kindOf("sbx-svc", "service")])
    reg().builds["bld-1"] = buildOf("bld-1") as any
    host.active.add("spunto-fc-build-bld-1")
    try {
      const t0 = Date.now()
      host.poolFree = 15 * GIB
      expect((await poolPanic(t0)).paused).toEqual([])
      host.poolFree = 5 * GIB
      expect((await poolPanic(t0)).paused.sort()).toEqual(["sbx-s", "sbx-svc"])
      host.poolFree = 60 * GIB
      expect((await poolPanic(t0 + HOUR)).resumed.sort()).toEqual(["sbx-s", "sbx-svc"])
    } finally {
      host.active.delete("spunto-fc-build-bld-1")
      await reset()
    }
  })

  it("two tiers: the second resumes first, the first at a later look and only if the room is still there", async () => {
    await twoTiers("4", async ({ poolPanic }) => {
      process.env.SPUNTO_FC_PANIC_RESUME_PCT = "3"
      process.env.SPUNTO_FC_PANIC_FIRST_RESUME_PCT = "6"
      await seed([kindOf("sbx-s", "sandbox"), kindOf("sbx-svc", "service")])
      const t0 = Date.now()
      host.poolFree = 5 * GIB
      expect((await poolPanic(t0)).paused).toHaveLength(2)
      _test.restart() // a restart of the daemon: the pauses are the registry's
      host.poolFree = 60 * GIB
      expect((await poolPanic(t0 + 60_000)).resumed).toEqual([]) // the minimum pause
      expect((await poolPanic(t0 + HOUR)).resumed).toEqual(["sbx-svc"])
      host.poolFree = 28 * GIB // 5.3 %: what the services write again
      expect(await poolPanic(t0 + HOUR + 5_000)).toEqual({ paused: [], resumed: [], wouldPause: [] })
      host.poolFree = 60 * GIB
      expect((await poolPanic(t0 + HOUR + 10_000)).resumed).toEqual(["sbx-s"])
      expect(calls().slice(2)).toEqual(["sbx-svc Resumed", "sbx-s Resumed"])
    })
  })

  it("two tiers: between the two thresholds the services come back while the sandboxes stay paused", async () => {
    await twoTiers("4", async ({ poolPanic }) => {
      process.env.SPUNTO_FC_PANIC_RESUME_PCT = "3"
      await seed([kindOf("sbx-s", "sandbox"), kindOf("sbx-svc", "service")])
      const t0 = Date.now()
      host.poolFree = 5 * GIB
      await poolPanic(t0)
      host.poolFree = 18 * GIB // 3.5 %
      expect((await poolPanic(t0 + HOUR)).resumed).toEqual(["sbx-svc"])
      for (let i = 1; i < 4; i++) expect(await poolPanic(t0 + HOUR * (1 + i))).toEqual({ paused: [], resumed: [], wouldPause: [] })
      host.poolFree = 60 * GIB
      expect((await poolPanic(t0 + HOUR * 6)).resumed).toEqual(["sbx-s"])
    })
  })

  it("a pause that failed is tried again at each look while others are paused, and said once", async () => {
    const { poolPanic } = await import("../src/engine/panic")
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      await seed([vmOf("sbx-a"), vmOf("sbx-b")])
      host.active.delete("spunto-fc-sbx-b") // systemd does not say it is up
      host.poolFree = 5 * GIB
      const t0 = Date.now()
      expect((await poolPanic(t0)).paused).toEqual(["sbx-a"])
      const said = () => warn.mock.calls.flat().filter((l) => String(l).includes("pausing")).length
      expect((await poolPanic(t0 + 5_000)).paused).toEqual([])
      expect(said()).toBe(1)
      host.active.add("spunto-fc-sbx-b")
      host.apiFailing = /^\/vm$/ // its VMM refuses
      expect((await poolPanic(t0 + 10_000)).paused).toEqual([])
      host.apiFailing = null
      expect((await poolPanic(t0 + 15_000)).paused).toEqual(["sbx-b"])
    } finally {
      host.apiFailing = null
      warn.mockRestore()
      await reset()
    }
  })

  it("a box started, made or resumed during a panic is paused at the next look; the others keep the time of their pause", async () => {
    const { poolPanic } = await import("../src/engine/panic")
    const { reg } = await import("../src/engine/registry")
    await seed([vmOf("sbx-a"), vmOf("sbx-b", "stopped")])
    try {
      host.poolFree = 5 * GIB
      const t0 = Date.now()
      expect((await poolPanic(t0)).paused).toEqual(["sbx-a"])
      await fc.start({ handle: "sbx-b" })
      expect((await poolPanic(t0 + 200_000)).paused).toEqual(["sbx-b"])
      expect(reg().vms["sbx-a"]!.frozenAt).toBe(new Date(t0).toISOString())
      host.poolFree = 60 * GIB
      expect((await poolPanic(t0 + 310_000)).resumed).toEqual(["sbx-a"])
      expect((await poolPanic(t0 + 510_000)).resumed).toEqual(["sbx-b"])
    } finally {
      await reset()
    }
  })

  it("a paused box stopped then started again before the next look is not taken for paused", async () => {
    const { poolPanic } = await import("../src/engine/panic")
    const { reg } = await import("../src/engine/registry")
    await seed([vmOf("sbx-a")])
    try {
      host.poolFree = 5 * GIB
      await poolPanic()
      await fc.stop({ handle: "sbx-a" })
      await until(() => reg().vms["sbx-a"]!.state === "stopped")
      await fc.start({ handle: "sbx-a" })
      expect(reg().vms["sbx-a"]!.frozenAt).toBeUndefined()
      expect((await poolPanic()).paused).toEqual(["sbx-a"])
    } finally {
      await reset()
    }
  })

  it("a snapshot does not wake a box the panic holds: before it, during it, or let go during it", async () => {
    const { poolPanic } = await import("../src/engine/panic")
    const { reg } = await import("../src/engine/registry")
    const h = "sbx-pn1"
    await seed([vmOf(h, "stopped")])
    await fc.start({ handle: h })
    const settled = (ref: string) => until(() => reg().templates[ref]?.state !== "pending")
    try {
      const t0 = Date.now()
      host.api.length = 0
      host.poolFree = 8 * GIB
      expect((await poolPanic(t0)).paused).toEqual([h])
      // Held before: neither kind of snapshot resumes it.
      await fc.snapshotDisks({ handle: h })
      await settled((await fc.snapshot({ handle: h })).ref)
      expect(states()).toEqual(["Paused", "Paused", "Paused"])
      host.poolFree = 60 * GIB
      expect((await poolPanic(t0 + HOUR)).resumed).toEqual([h])
      // Taken during the snapshot: it stays paused.
      host.api.length = 0
      let look: Promise<unknown> | undefined
      host.onSnapshot = () => {
        host.onSnapshot = null
        host.poolFree = 8 * GIB
        look = poolPanic(t0 + HOUR)
      }
      // The panic's pause is asked for while the box is held, and answered only after the snapshot is taken.
      host.onApi = (_v, path) => {
        if (path === "/snapshot/create") return new Promise((r) => setTimeout(r, 30))
        return path === "/vm" && states().length === 2 ? new Promise((r) => setTimeout(r, 150)) : undefined
      }
      await settled((await fc.snapshot({ handle: h })).ref)
      await look
      expect(reg().vms[h]!.frozenAt).toBeTruthy()
      expect(states()).toEqual(["Paused", "Paused"])
      // Let go of during the snapshot: resumed once, by the snapshot, after the disks are taken.
      host.api.length = 0
      host.commands.length = 0
      host.onSnapshot = () => {
        host.onSnapshot = null
        host.poolFree = 60 * GIB
        look = poolPanic(t0 + 3 * HOUR)
      }
      await settled((await fc.snapshot({ handle: h })).ref)
      await look
      expect(states()).toEqual(["Paused", "Resumed"])
      const disks = host.commands.findIndex((c) => c.startsWith("zfs snapshot") && c.includes(`vms/${h}`))
      expect(disks).toBeGreaterThan(-1)
      expect(host.commands.indexOf("api PATCH /vm Resumed")).toBeGreaterThan(disks)
      expect(reg().vms[h]!.frozenAt).toBeUndefined()
    } finally {
      host.onSnapshot = null
      host.onApi = null
      await reset()
    }
  })

  it("two tiers: a builder is paused with the first, resumed after a restart, and its 2 h do not run meanwhile", async () => {
    await twoTiers("4", async ({ poolPanic, nextLookSec }) => {
      const { reg, save } = await import("../src/engine/registry")
      const { startBuild } = await import("../src/engine/builds")
      const h = "build-bld-pn"
      const real = Date.now
      let skip = 0
      const clock = vi.spyOn(Date, "now").mockImplementation(() => real() + skip)
      const quiet = vi.spyOn(console, "error").mockImplementation(() => {})
      try {
        await seed([kindOf("sbx-svc", "service")])
        reg().builds["bld-pn"] = buildOf("bld-pn") as any
        save()
        host.active.add(`spunto-fc-${h}`)
        host.poolFree = 15 * GIB
        const t0 = Date.now()
        expect((await poolPanic(t0)).paused).toEqual([h])
        _test.restart()
        const b = reg().builds["bld-pn"]!
        expect(b.frozenAt).toBeTruthy()
        startBuild(b, null)
        await new Promise((r) => setTimeout(r, 50))
        skip = 3 * HOUR
        await new Promise((r) => setTimeout(r, 1_200))
        expect(b.state).toBe("running")
        expect(host.active.has(`spunto-fc-${h}`)).toBe(true)
        host.poolFree = 60 * GIB
        expect(await nextLookSec()).toBe(3600) // the test's close interval: something is paused
        expect((await poolPanic(t0 + HOUR)).resumed).toEqual([h])
        expect(b.frozenAt).toBeUndefined()
        expect(calls()).toEqual([`${h} Paused`, `${h} Resumed`])
        skip = 6 * HOUR // running again: the time counts
        await until(() => b.state === "failed")
        expect(b.error).toContain("more than 2 h")
      } finally {
        clock.mockRestore()
        quiet.mockRestore()
        host.active.delete(`spunto-fc-${h}`)
      }
    })
  })

  it("a dry run says what each tier would pause, and pauses nothing", async () => {
    await twoTiers("4", async ({ poolPanic }) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
      try {
        await seed([kindOf("sbx-svc", "service"), kindOf("sbx-s", "sandbox")])
        process.env.SPUNTO_FC_PANIC_DRY_RUN = "1"
        host.poolFree = 15 * GIB
        expect((await poolPanic()).wouldPause).toEqual(["sbx-s"])
        host.poolFree = 5 * GIB
        expect((await poolPanic()).wouldPause).toEqual(["sbx-s", "sbx-svc"])
        const said = warn.mock.calls.flat().join("\n")
        expect(said).toMatch(/would pause 1 box\(es\) of the first tier: sbx-s \(sbx-s\)\n/)
        expect(said).toMatch(/would pause 1 box\(es\) of the second tier: sbx-svc \(sbx-svc\)/)
        expect(states()).toEqual([])
      } finally {
        warn.mockRestore()
      }
    })
  })

  it("a first tier that is no share of a pool, or not above the panic, is no first tier: said once, from the start", async () => {
    const { panicFirstPct, panicFirstResumePct, watchPool, stopPoolWatch } = await import("../src/engine/panic")
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      expect(panicFirstPct("", 4)).toBeUndefined()
      expect(panicFirstPct("6.5", 4)).toBe(6.5)
      expect(warn).not.toHaveBeenCalled()
      for (const bad of ["4", "0", "six", "100", "-1"]) expect(panicFirstPct(bad, 4)).toBeUndefined()
      expect(panicFirstPct("6", 0)).toBeUndefined() // the panic is off
      panicFirstPct("4", 4)
      expect(warn).toHaveBeenCalledTimes(6)
      expect(panicFirstResumePct(6, "8")).toBe(8)
      expect(panicFirstResumePct(6, "6")).toBe(7)
      warn.mockClear()
      process.env.SPUNTO_FC_PANIC_FIRST_POOL_FREE_PCT = "1.5"
      stopPoolWatch()
      watchPool(async () => {})
      expect(warn.mock.calls.flat().join()).toContain("SPUNTO_FC_PANIC_FIRST_POOL_FREE_PCT=1.5: not above the panic (2 %)")
    } finally {
      delete process.env.SPUNTO_FC_PANIC_FIRST_POOL_FREE_PCT
      stopPoolWatch()
      warn.mockRestore()
    }
  })

  it("a fork is refused under the reserve, like a new box, its source untouched", async () => {
    await seed([vmOf("sbx-a")])
    try {
      host.poolFree = 15 * GIB
      await expect(fc.fork({ handle: "sbx-a" })).rejects.toMatchObject({ code: "invalid", message: expect.stringContaining("nearly full") })
      await expect(fc.fork({ handle: "sbx-a", model: true })).rejects.toThrow("nearly full")
      expect(states()).toEqual([])
    } finally {
      await reset()
    }
  })

  // ── A VMM that does not answer ──
  const HANGS = 60_000 // `fc`'s own timeout
  /**
   * Only the timers are fake: the fake host answers on `setImmediate`. `stuck` VMMs answer when told to (`answer`), or fail
   * after HANGS. `turn` lets everything that waits for no timer go on.
   */
  const stuckVmms = async (first: string | undefined, fn: (p: typeof import("../src/engine/panic"), t: { stuck: Set<string>; answer: (h: string) => void; pass: (ms: number) => Promise<void>; said: (what: string) => number }) => Promise<void>) => {
    const stuck = new Set<string>()
    const waiting = new Map<string, () => void>()
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const turn = async () => {
      for (let i = 0; i < 40; i++) await new Promise((r) => setImmediate(r))
    }
    host.timedOut.clear()
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const pass = async (ms: number) => {
      await turn()
      await vi.advanceTimersByTimeAsync(ms)
      await turn()
    }
    host.onApi = (vmm, path) => {
      if (path !== "/vm" || !stuck.has(vmm)) return undefined
      return new Promise<void>((resolve) => {
        const timer = setTimeout(() => (host.timedOut.add(vmm), waiting.delete(vmm), resolve()), HANGS)
        waiting.set(vmm, () => (clearTimeout(timer), waiting.delete(vmm), resolve()))
      })
    }
    const run = async () => fn(await import("../src/engine/panic"), { stuck, answer: (h) => waiting.get(h)!(), pass, said: (what) => warn.mock.calls.flat().filter((l) => String(l).includes(what)).length })
    try {
      await (first ? twoTiers(first, run) : run())
    } finally {
      // Nothing left asked for the next test.
      for (const go of [...waiting.values()]) go()
      await turn()
      host.onApi = null
      host.timedOut.clear()
      vi.useRealTimers()
      warn.mockRestore()
      await reset()
    }
  }
  /** A look, and how long it took on the fake clock (0 when it is still going on after `max`). */
  const timed = async <T,>(look: Promise<T>, pass: (ms: number) => Promise<void>, max = 30_000) => {
    let out: T | undefined
    void look.then((r) => (out = r))
    let ms = 0
    for (await pass(0); !out && ms < max; ms += 500) await pass(500)
    expect(out, `the look is over within ${max} ms`).toBeDefined()
    return { out: out!, ms }
  }

  it("a VMM of the first tier that does not answer does not hold up the second: paused at the next look, in seconds", async () => {
    await stuckVmms("4", async ({ poolPanic }, { stuck, pass, said }) => {
      await seed([kindOf("sbx-j", "job"), kindOf("sbx-s", "sandbox"), kindOf("sbx-svc", "service")])
      stuck.add("sbx-j")
      const t0 = Date.now()
      host.poolFree = 15 * GIB
      const one = await timed(poolPanic(t0), pass)
      expect(one).toEqual({ out: { paused: ["sbx-s"], resumed: [], wouldPause: [] }, ms: 3_000 })
      host.poolFree = 0
      const two = await timed(poolPanic(t0 + 5_000), pass)
      expect(two).toEqual({ out: { paused: ["sbx-svc"], resumed: [], wouldPause: [] }, ms: 0 })
      expect(said("sbx-j not paused (no answer in 3 s; still asked)")).toBe(1)
      // Named once in "pausing", then once for its silence.
      expect(said("sbx-j")).toBe(2)
    })
  })

  it("more VMMs that do not answer than lanes do not keep the others from being paused, and are asked last the next time", async () => {
    await stuckVmms("4", async ({ poolPanic }, { stuck, pass }) => {
      const dead = Array.from({ length: 40 }, (_, i) => `sbx-x${i}`)
      await seed([...dead.map((h) => kindOf(h, "sandbox")), kindOf("sbx-svc", "service")])
      for (const h of dead) stuck.add(h)
      const t0 = Date.now()
      host.poolFree = 5 * GIB
      const one = await timed(poolPanic(t0), pass)
      expect(one.out.paused).toEqual(["sbx-svc"])
      expect(one.ms).toBe(9_000) // 40 over 16 lanes
      await pass(HANGS)
      const { reg } = await import("../src/engine/registry")
      reg().vms["sbx-new"] = kindOf("sbx-new", "service") as any
      host.active.add("spunto-fc-sbx-new")
      host.api.length = 0
      const two = poolPanic(t0 + 70_000)
      await pass(0)
      expect(calls()[0]).toBe("sbx-new Paused")
      expect((await timed(two, pass)).out.paused).toEqual(["sbx-new"])
    })
  })

  it("a pause answered late is in the registry from then on, and the box resumes like the others", async () => {
    await stuckVmms(undefined, async ({ poolPanic }, { stuck, answer, pass, said }) => {
      const { reg } = await import("../src/engine/registry")
      await seed([vmOf("sbx-a")])
      stuck.add("sbx-a")
      const t0 = Date.now()
      host.poolFree = 5 * GIB
      expect((await timed(poolPanic(t0), pass)).out.paused).toEqual([])
      expect(reg().vms["sbx-a"]!.frozenAt).toBeUndefined()
      // No second request while the first is not over, whether the pool is still low or not.
      for (let i = 1; i < 6; i++) expect(await timed(poolPanic(t0 + i * 5_000), pass)).toMatchObject({ out: { paused: [] }, ms: 0 })
      host.poolFree = 60 * GIB
      expect((await timed(poolPanic(t0 + HOUR), pass)).out.resumed).toEqual([])
      expect(calls()).toEqual(["sbx-a Paused"])
      await pass(20_000)
      answer("sbx-a")
      stuck.clear()
      await pass(0)
      expect(registry().vms["sbx-a"].frozenAt).toBe(new Date(t0).toISOString())
      expect(said("sbx-a paused late")).toBe(1)
      expect((await timed(poolPanic(t0 + HOUR), pass)).out.resumed).toEqual(["sbx-a"])
      expect(calls()).toEqual(["sbx-a Paused", "sbx-a Resumed"])
    })
  })

  it("a pause never answered is asked again once the request has failed, and not said again", async () => {
    await stuckVmms(undefined, async ({ poolPanic }, { stuck, pass, said }) => {
      await seed([vmOf("sbx-a")])
      stuck.add("sbx-a")
      host.poolFree = 0
      await timed(poolPanic(), pass)
      await pass(HANGS)
      expect(await timed(poolPanic(), pass)).toMatchObject({ out: { paused: [] }, ms: 3_000 })
      expect(calls()).toEqual(["sbx-a Paused", "sbx-a Paused"])
      expect(said("sbx-a not paused")).toBe(1)
      expect(said("pausing 1 box(es)")).toBe(1)
      await pass(HANGS)
      stuck.clear()
      host.timedOut.clear()
      expect((await timed(poolPanic(), pass)).out.paused).toEqual(["sbx-a"])
    })
  })

  it("systemd that does not answer does not hold up a look either, and the pause goes on once it has", async () => {
    await stuckVmms(undefined, async ({ poolPanic }, { pass }) => {
      const { reg } = await import("../src/engine/registry")
      await seed([vmOf("sbx-a"), vmOf("sbx-b")])
      let go = () => {}
      host.commandGate = { match: "is-active --quiet spunto-fc-sbx-a", open: new Promise<void>((r) => (go = r)) }
      try {
        host.commands.length = 0
        host.poolFree = 0
        expect(await timed(poolPanic(), pass)).toMatchObject({ out: { paused: ["sbx-b"] }, ms: 3_000 })
        await timed(poolPanic(), pass)
        expect(host.commands.filter((c) => c === "systemctl is-active --quiet spunto-fc-sbx-a").length).toBe(1)
        go()
        await pass(0)
        expect(calls()).toEqual(["sbx-b Paused", "sbx-a Paused"])
        expect(reg().vms["sbx-a"]!.frozenAt).toBeTruthy()
      } finally {
        go()
        host.commandGate = null
      }
    })
  })

  it("a resume that is not answered holds up neither its tier nor the first, which still comes at a later look", async () => {
    await stuckVmms("4", async ({ poolPanic }, { stuck, answer, pass, said }) => {
      const { reg } = await import("../src/engine/registry")
      const dead = Array.from({ length: 20 }, (_, i) => `sbx-x${i}`)
      await seed([...dead.map((h) => kindOf(h, "service")), kindOf("sbx-svc", "service"), kindOf("sbx-s", "sandbox")])
      const t0 = Date.now()
      host.poolFree = 0
      expect((await timed(poolPanic(t0), pass)).out.paused).toHaveLength(22)
      for (const h of dead) stuck.add(h)
      host.api.length = 0
      host.poolFree = 60 * GIB
      expect(await timed(poolPanic(t0 + HOUR), pass)).toMatchObject({ out: { resumed: ["sbx-svc"] }, ms: 6_000 })
      expect(await timed(poolPanic(t0 + HOUR + 5_000), pass)).toMatchObject({ out: { resumed: ["sbx-s"] }, ms: 0 })
      // Asked once each, and still paused as far as the registry knows, a new panic included.
      host.poolFree = 0
      expect((await timed(poolPanic(t0 + HOUR + 10_000), pass)).out.paused.sort()).toEqual(["sbx-s", "sbx-svc"])
      expect(calls().filter((c) => c.startsWith("sbx-x"))).toEqual(dead.map((h) => `${h} Resumed`))
      expect(reg().vms["sbx-x0"]!.frozenAt).toBeTruthy()
      expect(said("sbx-x0 not resumed")).toBe(1)
      // Answered late: the next look sees it running, and pauses it again.
      stuck.delete("sbx-x0")
      answer("sbx-x0")
      await pass(0)
      expect(registry().vms["sbx-x0"].frozenAt).toBeUndefined()
      expect((await timed(poolPanic(t0 + HOUR + 15_000), pass)).out.paused).toEqual(["sbx-x0"])
    })
  })

  it("no VMM of the second tier answers its resume: the first waits one look for them, not for good", async () => {
    await stuckVmms("4", async ({ poolPanic }, { stuck, pass, said }) => {
      await seed([kindOf("sbx-svc", "service"), kindOf("sbx-s", "sandbox")])
      const t0 = Date.now()
      host.poolFree = 0
      await timed(poolPanic(t0), pass)
      stuck.add("sbx-svc")
      host.api.length = 0
      host.poolFree = 60 * GIB
      expect(await timed(poolPanic(t0 + HOUR), pass)).toMatchObject({ out: { resumed: [] }, ms: 3_000 })
      expect((await timed(poolPanic(t0 + HOUR + 5_000), pass)).out.resumed).toEqual(["sbx-s"])
      expect(calls()).toEqual(["sbx-svc Resumed", "sbx-s Resumed"])
      // Retried once the request has failed, said once; known to be stuck, it does not cost the first another look.
      await pass(HANGS)
      host.poolFree = 0
      expect((await timed(poolPanic(t0 + 2 * HOUR), pass)).out.paused).toEqual(["sbx-s"])
      host.poolFree = 60 * GIB
      expect(await timed(poolPanic(t0 + 3 * HOUR), pass)).toMatchObject({ out: { resumed: ["sbx-s"] }, ms: 3_000 })
      expect(calls().slice(2)).toEqual(["sbx-s Paused", "sbx-svc Resumed", "sbx-s Resumed"])
      expect(said("sbx-svc not resumed")).toBe(1)
    })
  })

  it("a snapshot waits for the panic's request still going on after its look, and keeps the box paused", async () => {
    await stuckVmms(undefined, async ({ poolPanic, whilePaused }, { stuck, answer, pass }) => {
      const { reg } = await import("../src/engine/registry")
      await seed([vmOf("sbx-a")])
      stuck.add("sbx-a")
      host.poolFree = 5 * GIB
      await timed(poolPanic(), pass)
      let taken = false
      const snapshot = whilePaused(reg().vms["sbx-a"]!, async () => void (taken = true))
      await pass(10_000)
      expect(taken).toBe(false)
      expect(calls()).toEqual(["sbx-a Paused"])
      stuck.clear()
      answer("sbx-a")
      await pass(0)
      await snapshot
      expect(taken).toBe(true)
      expect(calls()).toEqual(["sbx-a Paused", "sbx-a Paused"])
    })
  })

  // ── 0 free is a full pool, no answer is not known ──
  const UNKNOWN = ["", "-", "none"]

  it("0 free: both tiers are paused; an answer that is no number, or a read that fails, pauses nothing", async () => {
    await twoTiers("4", async ({ poolPanic }) => {
      await seed([kindOf("sbx-svc", "service"), kindOf("sbx-s", "sandbox")])
      for (const said of UNKNOWN) {
        host.poolFree = said
        expect(await poolPanic()).toEqual({ paused: [], resumed: [], wouldPause: [] })
      }
      host.poolFree = 0
      host.failing = /available/
      await expect(poolPanic()).rejects.toThrow("available")
      host.failing = null
      expect(states()).toEqual([])
      expect((await poolPanic()).paused.sort()).toEqual(["sbx-s", "sbx-svc"])
      // Nor does it resume anything.
      for (const said of [0, ...UNKNOWN]) {
        host.poolFree = said
        expect((await poolPanic(Date.now() + HOUR)).resumed).toEqual([])
      }
    })
  })

  it("0 free: the next look is close; unknown: as far as before", async () => {
    const { nextLookSec } = await import("../src/engine/panic")
    try {
      await seed([vmOf("sbx-a")])
      host.poolFree = 0
      expect(await nextLookSec()).toBe(3600) // the test's close interval
      for (const said of UNKNOWN) {
        host.poolFree = said
        expect(await nextLookSec()).toBe(30)
      }
      host.failing = /available/
      await expect(nextLookSec()).rejects.toThrow("available")
    } finally {
      host.failing = null
      await reset()
    }
  })

  it("0 free: the pool's size is what is used, and so is the reserve's share; unknown: no size, the fixed reserve", async () => {
    const { poolFree, poolSize, poolReserve } = await import("../src/engine/zfs")
    try {
      host.poolUsed = 500 * GIB
      host.poolFree = 0
      expect([await poolFree(), await poolSize(), await poolReserve()]).toEqual([0, 500 * GIB, 25 * GIB])
      for (const said of UNKNOWN) {
        host.poolFree = said
        expect([await poolFree(), await poolSize(), await poolReserve()]).toEqual([undefined, 0, 5 * GIB])
      }
      host.failing = /available/
      for (const read of [poolFree, poolSize, poolReserve]) await expect(read()).rejects.toThrow("available")
    } finally {
      host.failing = null
      await reset()
    }
  })

  it("0 free: a create, a fork, a grow and a box over its own disk are refused; unknown: let in, as before", async () => {
    const { assertPoolRoom } = await import("../src/engine/zfs")
    await seed([vmOf("sbx-a")])
    try {
      const ways = [{}, { grow: true }, { reuse: true }]
      host.poolFree = 0
      for (const way of ways) await expect(assertPoolRoom(way)).rejects.toMatchObject({ code: "invalid", message: expect.stringContaining("nearly full (0.0 GB left)") })
      await expect(fc.fork({ handle: "sbx-a" })).rejects.toThrow("nearly full")
      await expect(fc.grow({ handle: "sbx-a", disk: "root", gb: 80 })).rejects.toThrow("nearly full")
      await expect(fc.create({ sandboxId: "full", name: "full", image: "img:g", bootstrap: "true", env: { SPUNTO_SANDBOX_TOKEN: "sbx_x" } })).rejects.toThrow("nearly full")
      expect(states()).toEqual([])
      for (const said of UNKNOWN) {
        host.poolFree = said
        for (const way of ways) await assertPoolRoom(way)
      }
      // A read that fails still refuses, with its own error.
      host.failing = /available/
      for (const way of ways) await expect(assertPoolRoom(way)).rejects.toThrow("available")
    } finally {
      host.failing = null
      await reset()
    }
  })

  it("0 free: no RAM is written into the pool; unknown: written, as before", async () => {
    const { noRoomFor } = await import("../src/engine/memory")
    try {
      host.poolFree = 0
      expect(await noRoomFor(GIB)).toContain("no room in the machine's disk pool for 1.0 GB of memory (0.0 GB left")
      for (const said of UNKNOWN) {
        host.poolFree = said
        expect(await noRoomFor(GIB)).toBeUndefined()
      }
      host.failing = /available/
      await expect(noRoomFor(GIB)).rejects.toThrow("available")
    } finally {
      host.failing = null
      await reset()
    }
  })

  it("0 free: the pool is said low, and pruned hard; unknown: neither", async () => {
    const { warnIfPoolLow, pruneDisks } = await import("../src/engine/prune")
    const { reg } = await import("../src/engine/registry")
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const build = (ref: string, days: number) => buildOf(ref, { state: "ready", image: "img:low", createdAt: new Date(Date.now() - days * 86_400_000).toISOString() })
    try {
      await seed([])
      // The older of the two goes under the alert only (one kept, a day or more).
      for (const b of [build("bld-new", 0), build("bld-old", 2)]) reg().builds[b.ref] = b as any
      for (const said of UNKNOWN) {
        host.poolFree = said
        expect(await warnIfPoolLow()).toBe(false)
      }
      host.failing = /available/
      await pruneDisks()
      host.failing = null
      expect(warn.mock.calls.flat().join()).not.toContain("POOL LOW")
      expect(Object.keys(reg().builds)).toEqual(["bld-new", "bld-old"])
      host.poolFree = 0
      await pruneDisks()
      expect(warn.mock.calls.flat().join()).toContain("POOL LOW: 0.0 GB free (0.0 %), 25.0 GB reserved")
      expect(Object.keys(reg().builds)).toEqual(["bld-new"])
    } finally {
      host.failing = null
      warn.mockRestore()
      await reset()
    }
  })

  it("0 free: the host's info says 0; unknown: nothing", async () => {
    const { firecrackerHostInfo } = await import("../src/engine/usage")
    await seed([])
    try {
      host.poolFree = 0
      expect((await firecrackerHostInfo()).poolFreeGb).toBe(0)
      for (const said of UNKNOWN) {
        host.poolFree = said
        expect((await firecrackerHostInfo()).poolFreeGb).toBeUndefined()
      }
      host.poolFree = 0
      host.failing = /available/
      expect((await firecrackerHostInfo()).poolFreeGb).toBeUndefined()
    } finally {
      host.failing = null
      await reset()
    }
  })

  it("a reserve raised to 10 % does not prune hard up to 20 %; the defaults have not moved", async () => {
    const { lowMark } = await import("../src/engine/prune")
    const before = (size: number, fixed: number, reservePct: number, alertPct: number) => Math.max(2 * Math.max(fixed, (size * reservePct) / 100), (size * alertPct) / 100)
    for (const size of [0, 50 * GIB, 100 * GIB, 376 * GIB, 7000 * GIB]) {
      for (const [reserve, alert] of [[5, 8], [3, 8], [5, 12]] as const) expect(lowMark(size, 5 * GIB, reserve, alert)).toBeCloseTo(before(size, 5 * GIB, reserve, alert), 0)
    }
    expect(lowMark(1000 * GIB, 5 * GIB, 10, 8)).toBe(100 * GIB)
    // Never under the reserve: new boxes refused with nothing making room.
    expect(lowMark(1000 * GIB, 5 * GIB, 15, 8)).toBe(150 * GIB)
  })

  it("warns under 8 % free and prunes harder", async () => {
    const { warnIfPoolLow } = await import("../src/engine/prune")
    host.poolUsed = 500 * GIB
    try {
      host.poolFree = 39 * GIB // 7.2 %, above twice the reserve (25 GB)
      expect(await warnIfPoolLow()).toBe(true)
      host.poolFree = 60 * GIB
      expect(await warnIfPoolLow()).toBe(false)
    } finally {
      await reset()
    }
  })
})

describe("Firecracker backend — drive cache_type (SPUNTO_FC_DRIVE_CACHE)", () => {
  it("sends no cache_type by default, Writeback when asked, the default for an unknown value (with a warning)", async () => {
    const { writableDrive } = await import("../src/engine/vmm")
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      delete process.env.SPUNTO_FC_DRIVE_CACHE
      expect(JSON.stringify(await writableDrive("ws", "/p"))).not.toContain("cache_type")
      process.env.SPUNTO_FC_DRIVE_CACHE = "unsafe"
      expect(await writableDrive("ws", "/p")).not.toHaveProperty("cache_type")
      expect(warn).not.toHaveBeenCalled()
      process.env.SPUNTO_FC_DRIVE_CACHE = " WriteBack "
      const body = JSON.stringify(await writableDrive("root", "/p"))
      expect(body).toContain('"cache_type":"Writeback"')
      expect(body).toContain('"is_read_only":false')
      process.env.SPUNTO_FC_DRIVE_CACHE = "fast"
      expect(await writableDrive("ws", "/p")).not.toHaveProperty("cache_type")
      expect(warn).toHaveBeenCalledTimes(1)
      expect(String(warn.mock.calls[0][0])).toContain("SPUNTO_FC_DRIVE_CACHE=fast")
    } finally {
      delete process.env.SPUNTO_FC_DRIVE_CACHE
      warn.mockRestore()
    }
  })
})

describe("Firecracker backend — discard for chosen boxes", () => {
  it("gives discard to a listed box although it is off for the others, and still needs Firecracker 1.17", async () => {
    const { writableDrive, resetDiscard } = await import("../src/engine/vmm")
    const box = { handle: "sbx-trial", sandboxId: "sbx_trial" }
    try {
      process.env.SPUNTO_FC_DISCARD = "0"
      resetDiscard()
      expect(await writableDrive("ws", "/p", box)).not.toHaveProperty("discard")
      process.env.SPUNTO_FC_DISCARD_BOXES = "sbx_other, sbx_trial"
      expect(await writableDrive("ws", "/p", box)).toMatchObject({ discard: true })
      expect(await writableDrive("ws", "/p", { handle: "sbx-x", sandboxId: "sbx_x" })).not.toHaveProperty("discard")
      delete process.env.SPUNTO_FC_DISCARD_BOXES
      writeFileSync(join(STATE, "discard-boxes"), "sbx-trial\n")
      expect(await writableDrive("root", "/p", box)).toMatchObject({ discard: true })
      rmSync(join(STATE, "discard-boxes"))
      host.fcVersion = "Firecracker v1.14.1"
      resetDiscard()
      process.env.SPUNTO_FC_DISCARD_BOXES = "sbx-trial"
      expect(await writableDrive("ws", "/p", box)).not.toHaveProperty("discard")
    } finally {
      delete process.env.SPUNTO_FC_DISCARD
      delete process.env.SPUNTO_FC_DISCARD_BOXES
      host.fcVersion = "Firecracker v1.17.0"
      resetDiscard()
    }
  })
})

describe("Firecracker backend — resources override the size (BAC-393)", () => {
  const input = (id: string, extra: object = {}) => ({ sandboxId: id, name: id, image: "img:r", from: "bld-r1", bootstrap: "true", env: { SPUNTO_SANDBOX_TOKEN: "sbx_x" }, ...extra })
  const seed = () => {
    writeFileSync(
      join(STATE, "registry.json"),
      JSON.stringify({ vms: {}, templates: {}, images: {}, builds: { "bld-r1": { ref: "bld-r1", buildId: "r1", image: "img:r", size: "small", net: 80, state: "ready", phase: "ready", pre: "", post: "", createdAt: "t" } } }),
    )
    _test.restart()
  }

  it("sizes publish the machine's bounds (limits) and each size's system disk", async () => {
    const sizes = (await fc.sizes()) as { id: string; diskGb?: number; limits?: any }[]
    expect(sizes.map((s) => s.id)).toEqual(["nano", "micro", "small", "default", "large", "xlarge"])
    expect(sizes[0]!.limits).toEqual({ cpus: { min: 0.25, max: 16 }, memoryMib: { min: 256, max: 32768 }, diskGb: { min: 10, max: 200 } })
    expect(sizes.find((s) => s.id === "xlarge")!.diskGb).toBe(60)
  })

  it("a create with resources boots that CPU, memory and system disk, kept in the registry", async () => {
    seed()
    host.commands.length = 0
    host.api.length = 0
    await fc.create(input("r1", { size: "small", resources: { cpus: 3, memoryMib: 3072, diskGb: 80 } }))
    await until(() => registry().vms["sbx-r1"].state !== "creating")
    expect(registry().vms["sbx-r1"]).toMatchObject({ state: "running", size: "small", resources: { cpus: 3, memoryMib: 3072, diskGb: 80 } })
    expect(host.api.find((c) => c.path === "/machine-config")!.body).toMatchObject({ vcpu_count: 3, mem_size_mib: 3072 })
    expect(host.commands).toContain(`zfs set volsize=${80 * 1024 ** 3} default/spunto/vms/sbx-r1-root`)
    expect(host.commands.find((c) => c.includes("--unit=spunto-fc-sbx-r1"))).toContain("MemoryHigh=3200M -p MemoryMax=3328M")
    await fc.destroy({ handle: "sbx-r1" })
  })

  it("a fractional cpus gives the guest ceil(cpus) vCPUs", async () => {
    seed()
    host.api.length = 0
    await fc.create(input("r2", { resources: { cpus: 1.5 } }))
    await until(() => registry().vms["sbx-r2"].state !== "creating")
    expect(host.api.find((c) => c.path === "/machine-config")!.body).toMatchObject({ vcpu_count: 2, mem_size_mib: 2048 })
    await fc.destroy({ handle: "sbx-r2" })
  })

  it("without resources: the size's preset, nothing recorded", async () => {
    seed()
    host.api.length = 0
    await fc.create(input("r3", { size: "large" }))
    await until(() => registry().vms["sbx-r3"].state !== "creating")
    expect(registry().vms["sbx-r3"]).not.toHaveProperty("resources")
    expect(host.api.find((c) => c.path === "/machine-config")!.body).toMatchObject({ vcpu_count: 4, mem_size_mib: 8192 })
    await fc.destroy({ handle: "sbx-r3" })
  })

  it("out of bounds, unknown field, wrong type: invalid, and nothing is made", async () => {
    seed()
    for (const resources of [{ cpus: 0.1 }, { cpus: 17 }, { memoryMib: 128 }, { memoryMib: 40000 }, { memoryMib: 1024.5 }, { diskGb: 5 }, { diskGb: 201 }, { cpus: "2" }, { gpus: 1 }, []]) {
      await expect(fc.create(input("rx", { resources }))).rejects.toMatchObject({ code: "invalid" })
    }
    expect(registry().vms["sbx-rx"]).toBeUndefined()
    await expect(fc.checkRoom({ sandboxId: "rx", resources: { diskGb: 9999 } })).rejects.toMatchObject({ code: "invalid" })
  })

  it("memory is admitted as asked: a box that does not fit is a capacity error", async () => {
    seed()
    // 16 GB slice, 15 GB touched: 1 GB left. 16 GB of RAM asked does not fit.
    host.slice = { max: 16 * 1024 ** 3, current: 15 * 1024 ** 3 }
    await expect(fc.create(input("r4", { resources: { memoryMib: 16384 } }))).rejects.toMatchObject({ code: "capacity", message: expect.stringMatching(/16384|not enough memory/) })
    expect(registry().vms["sbx-r4"]).toBeUndefined()
  })

  it("a box that loads a RAM cannot change its CPU or memory", async () => {
    writeFileSync(
      join(STATE, "registry.json"),
      JSON.stringify({ vms: {}, builds: {}, images: {}, templates: { "tpl-r": { ref: "tpl-r", handle: "sbx-src", size: "small", kind: "user", state: "ready", vmstate: "x", mem: "y", kernel: KERNEL_ID, createdAt: "t" } } }),
    )
    _test.restart()
    await expect(fc.create(input("r5", { from: "tpl-r", resources: { memoryMib: 4096 } }))).rejects.toMatchObject({ code: "invalid" })
    await expect(fc.checkRoom({ sandboxId: "r5", from: "tpl-r", resources: { cpus: 2 } })).rejects.toMatchObject({ code: "invalid" })
  })
})

describe("Firecracker backend — volumes (BAC-393)", () => {
  const P = "default/spunto"
  const input = (id: string, extra: object = {}) => ({ sandboxId: id, name: id, image: "img:v", from: "bld-v1", bootstrap: "echo hi", env: { SPUNTO_SANDBOX_TOKEN: "sbx_x" }, ...extra })
  const seed = () => {
    writeFileSync(
      join(STATE, "registry.json"),
      JSON.stringify({ vms: {}, templates: {}, images: {}, builds: { "bld-v1": { ref: "bld-v1", buildId: "v1", image: "img:v", size: "small", net: 90, state: "ready", phase: "ready", pre: "", post: "", createdAt: "t" } } }),
    )
    _test.restart()
    host.missing.clear()
    host.commands.length = 0
    host.api.length = 0
  }
  const make = async (id: string, extra: object = {}) => {
    await fc.create(input(id, extra))
    await until(() => registry().vms[`sbx-${id}`].state !== "creating")
    return registry().vms[`sbx-${id}`]
  }
  /** A box as they were made before 0.7: `volumes` absent, the implicit /workspace. */
  const makeOld = async (id: string) => {
    process.env.SPUNTO_FC_SINGLE_DISK_DEFAULT = "0"
    try {
      return await make(id)
    } finally {
      delete process.env.SPUNTO_FC_SINGLE_DISK_DEFAULT
    }
  }
  const bootstrapOf = () => Buffer.from(host.api.filter((c) => c.path === "/mmds").at(-1)!.body.spunto.bootstrap, "base64").toString()
  const driveIds = () => host.api.filter((c) => c.method === "PUT" && c.path.startsWith("/drives/")).map((c) => c.body.drive_id)

  it("a box with the implicit workspace of before 0.7 — ws/<id>, drive ws, bootstrap untouched, nothing recorded", async () => {
    seed()
    host.missing.add(`${P}/ws/v0`)
    const vm = await makeOld("v0")
    expect(vm.state).toBe("running")
    expect(vm).not.toHaveProperty("volumes")
    expect(host.commands).toContain(`zfs create -p -s -V 20G -o volblocksize=16k ${P}/ws/v0`)
    expect(driveIds()).toEqual(["root", "ws"])
    expect(bootstrapOf()).toBe("echo hi")
    expect((await fc.describe({ handle: "sbx-v0" }))).not.toHaveProperty("volumes")
    await fc.destroy({ handle: "sbx-v0" })
  })

  it("volumes: [] — one disk: no workspace made, no second drive, bootstrap untouched", async () => {
    seed()
    const vm = await make("v1", { volumes: [] })
    expect(vm.volumes).toEqual([])
    expect(host.commands.some((c) => c.startsWith("zfs create") && c.includes("/ws/v1"))).toBe(false)
    expect(driveIds()).toEqual(["root"])
    expect(bootstrapOf()).toBe("echo hi")
    await fc.destroy({ handle: "sbx-v1" })
    expect(host.commands.some((c) => c.includes("/ws/v1") && c.startsWith("zfs destroy"))).toBe(false)
  })

  it("volumes: made as vol/<id>/<name>, drives in order after the root, mounted by the bootstrap (MMDS), reported by describe", async () => {
    seed()
    for (const d of ["ws/v2", "vol/v2", "vol/v2/data", "vol/v2/cache"]) host.missing.add(`${P}/${d}`)
    const vm = await make("v2", { volumes: [{ name: "data", size: 5, mount: "/data", persist: "keep" }, { name: "cache", size: 2, mount: "/var/cache/app" }, { name: "workspace", size: 7, mount: "/workspace" }] })
    expect(vm.volumes).toEqual([
      { name: "data", sizeGb: 5, mount: "/data", persist: "keep" },
      { name: "cache", sizeGb: 2, mount: "/var/cache/app", persist: "box" },
      { name: "workspace", sizeGb: 7, mount: "/workspace", persist: "box" },
    ])
    expect(host.commands).toContain(`zfs create -p -s -V 5G -o volblocksize=16k ${P}/vol/v2/data`)
    expect(host.commands).toContain(`zfs create -p -s -V 2G -o volblocksize=16k ${P}/vol/v2/cache`)
    expect(host.commands).toContain(`zfs create -p -s -V 7G -o volblocksize=16k ${P}/ws/v2`)
    expect(host.commands.filter((c) => c.startsWith("mkfs.ext4")).length).toBe(3)
    // The workspace first (the init mounts vdb on /workspace), then the others as given.
    expect(driveIds()).toEqual(["root", "ws", "vol0", "vol1"])
    expect(host.commands.filter((c) => /drive\/vol[01]$/.test(c) && /^(mknod|mount --bind)/.test(c)).length).toBe(2)
    const b = bootstrapOf()
    expect(b).toContain("mount -t ext4 /dev/vdc '/data'")
    expect(b).toContain("mount -t ext4 /dev/vdd '/var/cache/app'")
    expect(b).not.toContain("umount /workspace")
    expect(b.endsWith("echo hi")).toBe(true)
    expect(await fc.describe({ handle: "sbx-v2" })).toMatchObject({ volumes: [{ name: "data", size: 5, mount: "/data", persist: "keep" }, { name: "cache", size: 2, mount: "/var/cache/app", persist: "box" }, { name: "workspace", size: 7, mount: "/workspace", persist: "box" }] })
    await fc.destroy({ handle: "sbx-v2" })
  })

  it("without a workspace volume the first volume is vdb: the bootstrap lets go of /workspace first", async () => {
    seed()
    for (const d of ["vol/v3", "vol/v3/data"]) host.missing.add(`${P}/${d}`)
    await make("v3", { volumes: [{ name: "data", size: 3, mount: "/data" }] })
    expect(driveIds()).toEqual(["root", "vol0"])
    expect(bootstrapOf()).toContain("umount /workspace")
    expect(bootstrapOf()).toContain("mount -t ext4 /dev/vdb '/data'")
    await fc.destroy({ handle: "sbx-v3" })
  })

  it("destroy keepVolumes keeps the `keep` volumes and destroys the `box` ones; a plain destroy takes everything", async () => {
    seed()
    for (const d of ["vol/v4", "vol/v4/keep", "vol/v4/tmp"]) host.missing.add(`${P}/${d}`)
    const volumes = [{ name: "keep", size: 1, mount: "/keep", persist: "keep" }, { name: "tmp", size: 1, mount: "/tmp2" }]
    await make("v4", { volumes })
    host.missing.clear()
    host.commands.length = 0
    await fc.destroy({ handle: "sbx-v4", keepVolumes: true })
    await until(() => !registry().vms["sbx-v4"])
    expect(host.commands).toContain(`zfs destroy -r ${P}/vol/v4/tmp`)
    expect(host.commands).not.toContain(`zfs destroy -r ${P}/vol/v4/keep`)
    expect(host.commands).not.toContain(`zfs destroy -r ${P}/vol/v4`)
    // A rebuild: same sandboxId; the kept volume is found again (no create, no mkfs), the other is new.
    host.missing.add(`${P}/vol/v4/tmp`)
    host.commands.length = 0
    host.volsizes.set(`${P}/vol/v4/keep`, 1024 ** 3)
    await make("v4", { volumes: [{ ...volumes[0]!, size: 3 }, volumes[1]] })
    expect(host.commands.some((c) => c.startsWith("zfs create") && c.includes("vol/v4/keep"))).toBe(false)
    expect(host.commands).toContain(`zfs set volsize=${3 * 1024 ** 3} ${P}/vol/v4/keep`)
    expect(host.commands).toContain(`zfs create -p -s -V 1G -o volblocksize=16k ${P}/vol/v4/tmp`)
    host.commands.length = 0
    await fc.destroy({ handle: "sbx-v4" })
    await until(() => !registry().vms["sbx-v4"])
    expect(host.commands).toContain(`zfs destroy -r ${P}/vol/v4/keep`)
    expect(host.commands).toContain(`zfs destroy -r ${P}/vol/v4`)
  })

  it("what Spunto Cloud sends with every create — volumes: [{ name: workspace, path: /workspace }], no size — is the implicit workspace as ever", async () => {
    const cloud = [{ name: "workspace", path: "/workspace" }]
    for (const single of [undefined, "0"]) {
      if (single) process.env.SPUNTO_FC_SINGLE_DISK_DEFAULT = single
      try {
        seed()
        host.missing.add(`${P}/ws/c0`)
        const vm = await make("c0", { volumes: cloud })
        expect(vm.state).toBe("running")
        expect(vm).not.toHaveProperty("volumes")
        expect(host.commands).toContain(`zfs create -p -s -V 20G -o volblocksize=16k ${P}/ws/c0`)
        expect(driveIds()).toEqual(["root", "ws"])
        expect(bootstrapOf()).toBe("echo hi")
        // a service's volume survives a rebuild
        host.missing.clear()
        host.commands.length = 0
        await fc.destroy({ handle: "sbx-c0", keepVolumes: true })
        await until(() => !registry().vms["sbx-c0"])
        expect(host.commands.some((c) => c === `zfs destroy -r ${P}/ws/c0`)).toBe(false)
      } finally {
        delete process.env.SPUNTO_FC_SINGLE_DISK_DEFAULT
      }
    }
    await expect(fc.checkRoom({ sandboxId: "c1", volumes: cloud as never })).resolves.toBeDefined()
  })

  it("a volume without a size is a mistake, but the legacy workspace shape; `path` is accepted for `mount`", async () => {
    seed()
    for (const volumes of [[{ name: "data", path: "/data" }], [{ name: "workspace", path: "/elsewhere" }], [{ name: "workspace", path: "/workspace" }, { name: "x", size: 1, mount: "/x" }]]) {
      await expect(fc.create(input("c2", { volumes }))).rejects.toMatchObject({ code: "invalid" })
    }
    host.missing.add(`${P}/vol/c3/data`)
    const vm = await make("c3", { volumes: [{ name: "data", size: 2, path: "/data" }] })
    expect(vm.volumes).toEqual([{ name: "data", sizeGb: 2, mount: "/data", persist: "box" }])
  })

  it("a box from before volumes: keepVolumes still keeps its /workspace, a plain destroy takes it", async () => {
    seed()
    host.missing.add(`${P}/ws/v5`)
    await make("v5")
    host.missing.clear()
    host.commands.length = 0
    await fc.destroy({ handle: "sbx-v5", keepVolumes: true })
    await until(() => !registry().vms["sbx-v5"])
    expect(host.commands.some((c) => c === `zfs destroy -r ${P}/ws/v5`)).toBe(false)
    await make("v5")
    host.commands.length = 0
    await fc.destroy({ handle: "sbx-v5" })
    await until(() => !registry().vms["sbx-v5"])
    expect(host.commands).toContain(`zfs destroy -r ${P}/ws/v5`)
  })

  describe("a destroy for good of a box that is no longer there", () => {
    const destroyed = () => host.commands.filter((c) => c.startsWith("zfs destroy"))
    /** A rebuild that stopped half-way: destroyed keeping its volumes, never made again. */
    const half = async (id: string, volumes?: object[]) => {
      seed()
      host.missing.add(`${P}/ws/${id}`)
      if (volumes) for (const d of [`vol/${id}`, ...volumes.map((v) => `vol/${id}/${(v as { name: string }).name}`)]) host.missing.add(`${P}/${d}`)
      await (volumes ? make(id, { volumes }) : makeOld(id))
      host.missing.clear()
      await fc.destroy({ handle: `sbx-${id}`, keepVolumes: true })
      await until(() => !registry().vms[`sbx-${id}`])
      host.commands.length = 0
      host.missing.add(`${P}/${volumes ? "ws" : "vol"}/${id}`)
    }

    it("takes the /workspace its rebuild had kept, once", async () => {
      await half("g1")
      await fc.destroy({ handle: "sbx-g1", sandboxId: "g1" })
      expect(destroyed()).toEqual([`zfs destroy -r ${P}/ws/g1`])
      host.missing.add(`${P}/ws/g1`)
      host.commands.length = 0
      await fc.destroy({ handle: "sbx-g1", sandboxId: "g1" })
      expect(destroyed()).toEqual([])
    })

    it("takes its other volumes, each before what holds them", async () => {
      await half("g2", [{ name: "data", size: 1, mount: "/data", persist: "keep" }])
      host.volumesUnder.set(`${P}/vol/g2`, `${P}/vol/g2/data\n`)
      await fc.destroy({ handle: "sbx-g2", sandboxId: "g2" })
      expect(destroyed()).toEqual([`zfs destroy -r ${P}/vol/g2/data`, `zfs destroy -r ${P}/vol/g2`])
    })

    it("takes nothing when told to keep, without the box's id, or with another's", async () => {
      await half("g3")
      await fc.destroy({ handle: "sbx-g3", sandboxId: "g3", keepVolumes: true })
      await fc.destroy({ handle: "sbx-g3" })
      await fc.destroy({ handle: "sbx-other", sandboxId: "g3" })
      await fc.destroy({ handle: "sbx-", sandboxId: "" })
      for (const id of ["g3/x", "g3@ready", "../ws/g3", "g3 x"]) await fc.destroy({ handle: `sbx-${id}`, sandboxId: id })
      expect(host.commands.filter((c) => c.startsWith("zfs"))).toEqual([])
    })

    it("takes nothing once the box is made again, even when asked before", async () => {
      await half("g4")
      // The first destroy holds the box's turn; the second waits behind it, and a create comes before its turn.
      let open = () => {}
      host.commandGate = { match: `zfs list -H -o name ${P}/ws/g4`, open: new Promise<void>((r) => (open = r)) }
      const first = fc.destroy({ handle: "sbx-g4", sandboxId: "g4" })
      await until(() => host.commands.some((c) => c.includes("/ws/g4")))
      host.commandGate = null
      const second = fc.destroy({ handle: "sbx-g4", sandboxId: "g4" })
      await fc.create(input("g4", { volumes: [{ name: "workspace", path: "/workspace" }] }))
      open()
      await Promise.all([first, second])
      await until(() => registry().vms["sbx-g4"]?.state === "running")
      expect(destroyed().filter((c) => c.endsWith("/ws/g4"))).toHaveLength(1)
    })

    it("fails when zfs cannot say what is left, rather than answer done", async () => {
      await half("g5")
      host.failing = /^zfs list -H -o name \S+\/ws\/g5$/
      try {
        await expect(fc.destroy({ handle: "sbx-g5", sandboxId: "g5" })).rejects.toThrow(/zfs list/)
      } finally {
        host.failing = null
      }
      expect(destroyed()).toEqual([])
    })
  })

  it("setBootExtra: kept with the box, in its next cold boot's bootstrap, taken away by an empty script, gone with the box", async () => {
    seed()
    await make("b1", { volumes: [] })
    const before = host.api.length
    expect(await fc.setBootExtra({ handle: "sbx-b1", script: "echo more" })).toEqual({ bytes: 9 })
    // The box running is not touched.
    expect(host.api.length).toBe(before)
    expect(registry().vms["sbx-b1"]).toMatchObject({ bootExtra: "echo more", bootstrap: "echo hi", state: "running" })
    const again = async () => {
      await fc.stop({ handle: "sbx-b1" })
      await until(() => registry().vms["sbx-b1"].state === "stopped")
      _test.restart()
      await fc.start({ handle: "sbx-b1" })
      return bootstrapOf()
    }
    expect(await again()).toMatch(/^# spunto boot extra\n[\s\S]*\necho hi$/)
    await expect(fc.setBootExtra({ handle: "sbx-b1", script: "x".repeat(4097) })).rejects.toMatchObject({ code: "invalid" })
    expect(registry().vms["sbx-b1"].bootExtra).toBe("echo more")
    expect(await fc.setBootExtra({ handle: "sbx-b1", script: "" })).toEqual({ bytes: 0 })
    expect(registry().vms["sbx-b1"]).not.toHaveProperty("bootExtra")
    expect(await again()).toBe("echo hi")
    await fc.setBootExtra({ handle: "sbx-b1", script: "echo more" })
    await fc.destroy({ handle: "sbx-b1" })
    await until(() => !registry().vms["sbx-b1"])
    await expect(fc.setBootExtra({ handle: "sbx-b1", script: "echo more" })).rejects.toMatchObject({ code: "not_found" })
    expect(await make("b1", { volumes: [] })).not.toHaveProperty("bootExtra")
  })

  describe("setBootstrap", () => {
    const stopped = async (h: string) => {
      await fc.stop({ handle: h })
      await until(() => registry().vms[h].state === "stopped")
      return (await fc.describe({ handle: h })).starts!
    }

    it("in the next cold boot, the one of the create brought back however many came after", async () => {
      seed()
      await make("s1", { volumes: [] })
      const h = "sbx-s1"
      const calls = host.api.length
      expect(await fc.setBootstrap({ handle: h, bootstrap: "echo two" })).toEqual({ bytes: 8, changed: true, original: false, starts: 1 })
      expect(host.api.length).toBe(calls)
      expect(registry().vms[h]).toMatchObject({ bootstrap: "echo two", originalBootstrap: "echo hi", state: "running" })
      // Asked again: the same, and what is kept is still the create's.
      expect(await fc.setBootstrap({ handle: h, bootstrap: "echo two" })).toMatchObject({ changed: false, original: false })
      expect(registry().vms[h].originalBootstrap).toBe("echo hi")
      await stopped(h)
      _test.restart()
      await fc.start({ handle: h })
      expect(bootstrapOf()).toBe("echo two")
      expect(await fc.setBootstrap({ handle: h, bootstrap: "echo three" })).toMatchObject({ changed: true, starts: 2 })
      expect(JSON.stringify(await fc.list())).not.toContain("originalBootstrap")
      const starts = await stopped(h)
      expect(await fc.setBootstrap({ handle: h, original: true, starts })).toEqual({ bytes: 7, changed: true, original: true, starts })
      expect(registry().vms[h]).not.toHaveProperty("originalBootstrap")
      await fc.start({ handle: h })
      expect(bootstrapOf()).toBe("echo hi")
    })

    it("goes back only on a box stopped, without a RAM, not started since", async () => {
      seed()
      await make("s2", { volumes: [] })
      const h = "sbx-s2"
      const back = (starts: number) => fc.setBootstrap({ handle: h, original: true, starts })
      await fc.setBootstrap({ handle: h, bootstrap: "echo two" })
      expect(await back(1)).toMatchObject({ changed: false, original: false, refused: "not_stopped" })
      const seen = await stopped(h)
      // Started and stopped by someone else since the caller looked.
      await fc.start({ handle: h })
      expect(await stopped(h)).toBe(seen + 1)
      expect(await back(seen)).toMatchObject({ changed: false, refused: "started", starts: seen + 1 })
      // A start under way when it is asked: it waits, and sees it.
      let open = () => {}
      host.commandGate = { match: `systemctl stop spunto-fc-${h}`, open: new Promise<void>((r) => (open = r)) }
      host.commands.length = 0
      const start = fc.start({ handle: h })
      await until(() => host.commands.some((c) => c.includes(`systemctl stop spunto-fc-${h}`)))
      const asked = back(seen + 1)
      host.commandGate = null
      open()
      await start
      expect(await asked).toMatchObject({ changed: false, refused: "not_stopped" })
      expect(registry().vms[h].bootstrap).toBe("echo two")
      await fc.pause({ handle: h })
      expect(await back(seen + 2)).toMatchObject({ refused: "not_stopped", detail: expect.stringContaining("pausing") })
      await until(() => registry().vms[h].state === "stopped")
      const paused = (await fc.describe({ handle: h })).starts!
      expect(await back(paused)).toMatchObject({ refused: "not_stopped", detail: expect.stringContaining("paused") })
      // A paused box that is stopped runs for a moment, to write its disk: counted.
      expect(await stopped(h)).toBe(paused + 1)
      expect(await back(paused)).toMatchObject({ refused: "started" })
      // The bootstrap of the create does not come back by the other way, unchecked.
      await expect(fc.setBootstrap({ handle: h, bootstrap: "echo hi" })).rejects.toMatchObject({ code: "invalid" })
      const done = await back(paused + 1)
      expect(done).toMatchObject({ changed: true, original: true })
      expect(done).not.toHaveProperty("refused")
      // Its answer lost, asked again, the box started meanwhile: done, not a refusal.
      await fc.start({ handle: h })
      expect(bootstrapOf()).toBe("echo hi")
      const twice = await back(paused + 1)
      expect(twice).toMatchObject({ changed: false, original: true })
      expect(twice).not.toHaveProperty("refused")
    })

    it("a resume counts as a start, and does not run the new one", async () => {
      seed()
      await make("s3", { volumes: [] })
      await fc.setBootstrap({ handle: "sbx-s3", bootstrap: "echo two" })
      await fc.pause({ handle: "sbx-s3" })
      await until(() => registry().vms["sbx-s3"].state === "stopped")
      await fc.start({ handle: "sbx-s3" })
      expect(await fc.describe({ handle: "sbx-s3" })).toMatchObject({ state: "running", starts: 2 })
      expect(host.api.filter((c) => c.path === "/mmds").at(-1)!.body.spunto.resume).toBe("reconnect")
    })

    it("refuses what it cannot keep, and a box on its way, at once; nothing changes", async () => {
      seed()
      await make("s4", { volumes: [] })
      const h = "sbx-s4"
      const bad: any[] = [{}, { bootstrap: "" }, { bootstrap: " \n" }, { bootstrap: 5 }, { bootstrap: "a\0b" }, { bootstrap: "x".repeat(120_001) }, { bootstrap: "x", original: true, starts: 1 }, { original: true }, { bootstrap: "x", starts: "1" }]
      for (const b of bad) await expect(fc.setBootstrap({ handle: h, ...b })).rejects.toMatchObject({ code: "invalid" })
      expect(registry().vms[h]).toMatchObject({ bootstrap: "echo hi", starts: 1 })
      await expect(fc.setBootstrap({ handle: "sbx-none", bootstrap: "x" })).rejects.toMatchObject({ code: "not_found" })
      await fc.stop({ handle: h })
      expect(await fc.setBootstrap({ handle: h, bootstrap: "echo two" })).toMatchObject({ changed: false, refused: "busy", detail: expect.stringContaining("stopping") })
      expect(registry().vms[h].bootstrap).toBe("echo hi")
      await until(() => registry().vms[h].state === "stopped")
    })

    it("is not in a copy: a box has the bootstrap of its own create", async () => {
      seed()
      await make("s5", { volumes: [] })
      await fc.setBootstrap({ handle: "sbx-s5", bootstrap: "echo two" })
      const { ref } = await fc.fork({ handle: "sbx-s5" })
      const copy = await make("s6", { from: ref, bootstrap: "echo own" })
      expect(copy).toMatchObject({ bootstrap: "echo own", starts: 1 })
      expect(copy).not.toHaveProperty("originalBootstrap")
    })
  })

  it("refuses what is not a volume: names, sizes, mounts, duplicates, a template — invalid, nothing made", async () => {
    seed()
    const bad: unknown[] = [
      "x", [{ name: "Data", size: 1, mount: "/d" }], [{ name: "d", size: 0, mount: "/d" }], [{ name: "d", size: 1.5, mount: "/d" }], [{ name: "d", size: 501, mount: "/d" }],
      [{ name: "d", size: 1, mount: "d" }], [{ name: "d", size: 1, mount: "/" }], [{ name: "d", size: 1, mount: "/a/../b" }], [{ name: "d", size: 1, mount: "/a b" }], [{ name: "d", size: 1, mount: "/proc/x" }],
      [{ name: "d", size: 1, mount: "/d", persist: "forever" }], [{ name: "workspace", size: 1, mount: "/data" }],
      [{ name: "d", size: 1, mount: "/d" }, { name: "d", size: 1, mount: "/e" }], [{ name: "d", size: 1, mount: "/d" }, { name: "e", size: 1, mount: "/d/" }],
      Array.from({ length: 9 }, (_, i) => ({ name: `v${i}`, size: 1, mount: `/v${i}` })),
    ]
    for (const volumes of bad) await expect(fc.create(input("vx", { volumes }))).rejects.toMatchObject({ code: "invalid" })
    expect(registry().vms["sbx-vx"]).toBeUndefined()
    await expect(fc.checkRoom({ sandboxId: "vx", volumes: [{ name: "D", size: 1, mount: "/d" }] })).rejects.toMatchObject({ code: "invalid" })
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: {}, builds: {}, images: {}, templates: { "tpl-v": { ref: "tpl-v", handle: "sbx-src", size: "small", kind: "disks", state: "ready", vmstate: "", mem: "", createdAt: "t" } } }))
    _test.restart()
    await expect(fc.create(input("vy", { from: "tpl-v", volumes: [] }))).rejects.toMatchObject({ code: "invalid", message: expect.stringMatching(/template/) })
  })

  it("a box with data volumes is not RAM-snapshotted, forked or archived yet: a clear invalid, not a zfs error", async () => {
    seed()
    for (const d of ["ws/v6", "vol/v6", "vol/v6/data"]) host.missing.add(`${P}/${d}`)
    await make("v6", { volumes: [{ name: "data", size: 5, mount: "/data" }] })
    for (const call of [() => fc.snapshot({ handle: "sbx-v6" }), () => fc.fork({ handle: "sbx-v6" }), () => fc.archive({ handle: "sbx-v6", targets: { root: { url: "http://x/r" } } })]) {
      await expect(call()).rejects.toMatchObject({ code: "invalid", message: expect.stringMatching(/volumes/) })
    }
    await expect(fc.grow({ handle: "sbx-v6", disk: "workspace", gb: 30 })).rejects.toMatchObject({ code: "invalid" })
    await fc.destroy({ handle: "sbx-v6" })
  })

  it("volumes: [] — grow takes the root, the workspace is refused", async () => {
    seed()
    await make("v7", { volumes: [] })
    await expect(fc.grow({ handle: "sbx-v7", disk: "workspace", gb: 30 })).rejects.toMatchObject({ code: "invalid" })
    expect(await fc.grow({ handle: "sbx-v7", disk: "root", gb: 50 })).toMatchObject({ disks: { root: 50 } })
    await fc.destroy({ handle: "sbx-v7" })
  })

  it("volumes: [] — RAM snapshot and fork take the system disk alone, and a box from them has no workspace either", async () => {
    seed()
    await make("v8", { volumes: [] })
    host.active.add("spunto-fc-sbx-v8")
    for (const [what, call] of [["snapshot", () => fc.snapshot({ handle: "sbx-v8" })], ["fork", () => fc.fork({ handle: "sbx-v8" })]] as const) {
      host.commands.length = 0
      const { ref } = await call()
      await until(() => registry().templates[ref]?.state === "ready")
      // Never a dataset under ws/ in a freeze, a clone or a template.
      expect(host.commands.filter((c) => c.startsWith("zfs snapshot")).every((c) => !c.includes("/ws/")), what).toBe(true)
      expect(host.commands.filter((c) => c.startsWith("zfs snapshot")).some((c) => c.includes("sbx-v8-root@")), what).toBe(true)
      expect(registry().templates[ref]).toMatchObject({ volumes: [] })
      host.commands.length = 0
      const id = `${what}c`
      await fc.create({ sandboxId: id, name: id, image: "i", from: ref, bootstrap: "true", env: { SPUNTO_SANDBOX_TOKEN: "sbx_x" } })
      await until(() => registry().vms[`sbx-${id}`].state !== "creating")
      expect(registry().vms[`sbx-${id}`], what).toMatchObject({ state: "running", volumes: [] })
      expect(host.commands.some((c) => c.includes("/ws/") && /^zfs (clone|create|snapshot)/.test(c)), what).toBe(false)
      expect(host.commands.some((c) => c.startsWith("zfs clone") && c.endsWith(`vms/sbx-${id}-root`)), what).toBe(true)
      await fc.destroy({ handle: `sbx-${id}` })
    }
  })

  it("volumes: [] — archive and restore move the system disk alone; a target for a workspace is not needed", async () => {
    seed()
    await make("va", { volumes: [] })
    await fc.stop({ handle: "sbx-va" })
    await until(() => registry().vms["sbx-va"].state === "stopped")
    host.commands.length = 0
    // The fake host runs no pipeline: the stream it would have written.
    host.onCommand = (line) => { if (line.includes("zstd -q -T0")) writeFileSync(join(STATE, "archive", "sbx-va", "root.zfs.zst"), "x") }
    await fc.archive({ handle: "sbx-va", targets: { root: { url: "http://bucket/root.zst?sig=1" } } })
    expect(registry().vms["sbx-va"]).toMatchObject({ state: "archived", archive: { root: "http://bucket/root.zst" } })
    expect(registry().vms["sbx-va"].archive).not.toHaveProperty("ws")
    expect(host.commands.some((c) => c.includes("/ws/va"))).toBe(false)
    expect(host.commands.some((c) => c.startsWith("zfs destroy") && c.endsWith("sbx-va-root"))).toBe(true)
    host.commands.length = 0
    await fc.restore({ handle: "sbx-va", targets: { root: { url: "http://bucket/root.zst?sig=2" } } })
    expect(registry().vms["sbx-va"].state).toBe("stopped")
    expect(host.commands.some((c) => c.includes("/ws/va"))).toBe(false)
    host.onCommand = null
  })

  it("a box with a workspace: an archive without its target is refused before anything is sent", async () => {
    seed()
    host.missing.add(`${P}/ws/vb`)
    await makeOld("vb")
    await fc.stop({ handle: "sbx-vb" })
    await until(() => registry().vms["sbx-vb"].state === "stopped")
    host.commands.length = 0
    await expect(fc.archive({ handle: "sbx-vb", targets: { root: { url: "http://bucket/root.zst" } } })).rejects.toMatchObject({ code: "invalid", message: expect.stringMatching(/ws disk/) })
    expect(host.commands.some((c) => c.startsWith("zfs snapshot") || c.includes("curl"))).toBe(false)
    expect(registry().vms["sbx-vb"].state).toBe("stopped")
  })

  it("a sized volume named workspace is the layout of a box from before volumes: RAM snapshot, fork, archive and the copies keep it", async () => {
    seed()
    host.missing.add(`${P}/ws/vw`)
    const wsVolume = { name: "workspace", size: 7, mount: "/workspace", persist: "keep" }
    await make("vw", { volumes: [wsVolume] })
    host.active.add("spunto-fc-sbx-vw")
    for (const [what, call] of [["snapshot", () => fc.snapshot({ handle: "sbx-vw" })], ["fork", () => fc.fork({ handle: "sbx-vw", model: true })]] as const) {
      host.commands.length = 0
      const { ref } = await call()
      await until(() => registry().templates[ref]?.state === "ready")
      // The same two datasets as a box from before volumes: root and ws/<id>.
      expect(host.commands.some((c) => c.startsWith("zfs snapshot") && c.includes(`${P}/ws/vw@`)), what).toBe(true)
      expect(registry().templates[ref], what).toMatchObject({ volumes: [{ name: "workspace", sizeGb: 7, persist: "keep" }] })
      host.commands.length = 0
      const id = `vw-${what}`
      host.missing.add(`${P}/ws/${id}`)
      await fc.create({ sandboxId: id, name: id, image: "i", from: ref, bootstrap: "true", env: { SPUNTO_SANDBOX_TOKEN: "sbx_x" } })
      await until(() => registry().vms[`sbx-${id}`].state !== "creating")
      expect(registry().vms[`sbx-${id}`], what).toMatchObject({ state: "running", volumes: [{ name: "workspace", sizeGb: 7, persist: "keep" }] })
      // Cloned from the source's workspace, never made empty.
      expect(host.commands.some((c) => c.startsWith("zfs clone") && c.endsWith(`${P}/ws/${id}`)), what).toBe(true)
      expect(host.commands.some((c) => c.startsWith("mkfs.ext4")), what).toBe(false)
      await fc.destroy({ handle: `sbx-${id}` })
    }
    await fc.stop({ handle: "sbx-vw" })
    await until(() => registry().vms["sbx-vw"].state === "stopped")
    host.onCommand = (line) => { if (line.includes("zstd -q -T0")) for (const part of ["root", "ws"]) writeFileSync(join(STATE, "archive", "sbx-vw", `${part}.zfs.zst`), "x") }
    host.commands.length = 0
    await fc.archive({ handle: "sbx-vw", targets: { root: { url: "http://b/r" }, ws: { url: "http://b/w" } } })
    expect(host.commands.some((c) => c.includes("/ws/vw@archive"))).toBe(true)
    host.onCommand = null
  })

  it("a destroy that failed (zvol busy) is taken up again by the sweep, not at the next start of the daemon", async () => {
    seed()
    await make("vz", { volumes: [] })
    const vm = registry().vms["sbx-vz"]
    // As a destroy that gave up on a busy zvol leaves it.
    vm.state = "destroying"
    vm.error = "destroy failed: zfs destroy -r default/spunto/vms/sbx-vz-root: cannot destroy: dataset is busy"
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ ...registry(), vms: { "sbx-vz": vm } }))
    _test.restart()
    host.commands.length = 0
    await _test.sweepDestroying()
    expect(host.commands.some((c) => c.startsWith("zfs destroy") && c.endsWith("sbx-vz-root"))).toBe(true)
    expect(registry().vms["sbx-vz"]).toBeUndefined()
  })

  it("the sweep leaves alone a box whose destroy is going on (no error yet)", async () => {
    seed()
    await make("vy2", { volumes: [] })
    const vm = registry().vms["sbx-vy2"]
    vm.state = "destroying"
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ ...registry(), vms: { "sbx-vy2": vm } }))
    _test.restart()
    host.commands.length = 0
    await _test.sweepDestroying()
    expect(host.commands.some((c) => c.startsWith("zfs destroy"))).toBe(false)
    expect(registry().vms["sbx-vy2"]).toBeDefined()
  })

  it("a template of a box with two disks stays a two-disk box: volumes: [] with it is refused, not converted", async () => {
    seed()
    host.missing.add(`${P}/ws/v9`)
    await makeOld("v9")
    host.active.add("spunto-fc-sbx-v9")
    const { ref } = await fc.snapshotDisks({ handle: "sbx-v9" })
    await expect(fc.create(input("v9b", { from: ref, volumes: [] }))).rejects.toMatchObject({ code: "invalid", message: expect.stringMatching(/template/) })
    host.missing.add(`${P}/ws/v9c`)
    await fc.create({ sandboxId: "v9c", name: "v9c", image: "i", from: ref, bootstrap: "true", env: { SPUNTO_SANDBOX_TOKEN: "sbx_x" } })
    await until(() => registry().vms["sbx-v9c"].state !== "creating")
    expect(registry().vms["sbx-v9c"]).not.toHaveProperty("volumes")
    expect(host.commands).toContain(`zfs clone ${P}/templates/${ref}-ws@ready ${P}/ws/v9c`)
  })
})

describe("Firecracker backend — grow and snapshotDisks per disk (BAC-393)", () => {
  const P = "default/spunto"
  const GIB = 1024 ** 3
  const volumes = [{ name: "workspace", sizeGb: 5, mount: "/workspace", persist: "box" }, { name: "data", sizeGb: 3, mount: "/data", persist: "keep" }, { name: "cache", sizeGb: 2, mount: "/cache", persist: "box" }]
  const vm = (id: string, net: number, extra: Record<string, unknown> = {}) => ({ handle: `sbx-${id}`, sandboxId: id, name: id, size: "small", image: "i", net, env: { SPUNTO_SANDBOX_TOKEN: "sbx_x" }, bootstrap: "true", state: "running", kernel: KERNEL_ID, createdAt: "t", ...extra })
  const seed = (vms: Record<string, unknown>) => {
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms, templates: {}, images: {}, builds: {} }))
    _test.restart()
    host.missing.clear()
    host.commands.length = 0
    host.api.length = 0
  }

  it("grow: one volume by name, the root by name; every disk's size comes back; never a shrink; unknown name invalid", async () => {
    seed({ "sbx-gv1": vm("gv1", 91, { volumes }), "sbx-gv2": vm("gv2", 92) })
    host.active.add("spunto-fc-sbx-gv1")
    host.volsizes.set(`${P}/vol/gv1/data`, 3 * GIB)
    host.volsizes.set(`${P}/vol/gv1/cache`, 2 * GIB)
    host.volsizes.set(`${P}/ws/gv1`, 5 * GIB)
    const r = await fc.grow({ handle: "sbx-gv1", disk: "data", gb: 10 })
    expect(r).toMatchObject({ changed: true, running: true, disks: { root: 10, workspace: 5, data: 10, cache: 2 } })
    expect(host.commands).toContain(`zfs set volsize=${10 * GIB} ${P}/vol/gv1/data`)
    expect(host.commands.some((c) => c.startsWith("zfs set volsize") && c.includes("/cache"))).toBe(false)
    // The guest is told of every drive (Firecracker re-reads their size): root, ws, vol0 (data), vol1.
    expect(host.api.filter((c) => c.method === "PATCH" && c.path.startsWith("/drives/")).map((c) => c.body.drive_id)).toEqual(["root", "ws", "vol0", "vol1"])
    await expect(fc.grow({ handle: "sbx-gv1", disk: "data", gb: 4 })).rejects.toMatchObject({ code: "invalid", message: expect.stringMatching(/only grow/) })
    await expect(fc.grow({ handle: "sbx-gv1", disk: "nope", gb: 40 })).rejects.toMatchObject({ code: "invalid" })
    await expect(fc.grow({ handle: "sbx-gv1", disk: "data" })).rejects.toMatchObject({ code: "invalid" })
    await expect(fc.grow({ handle: "sbx-gv1", disk: "data", gb: 501 })).rejects.toMatchObject({ code: "invalid" })
    expect(await fc.grow({ handle: "sbx-gv1", disk: "root", gb: 60 })).toMatchObject({ disks: { root: 60 } })
    // A box from before volumes: `workspace` is its /workspace.
    expect(await fc.grow({ handle: "sbx-gv2", disk: "workspace", gb: 30 })).toMatchObject({ disks: { workspace: 30 } })
  })

  it("snapshotDisks without argument takes every disk at one instant; a box from it has the same volumes, cloned", async () => {
    seed({ "sbx-sd1": vm("sd1", 93, { volumes }) })
    host.active.add("spunto-fc-sbx-sd1")
    const { ref } = await fc.snapshotDisks({ handle: "sbx-sd1" })
    expect(host.api.map((c) => (c.path === "/vm" ? c.body.state : c.path))).toEqual(["Paused", "Resumed"])
    expect(host.commands).toContain(`zfs snapshot ${P}/vms/sbx-sd1-root@${ref} ${P}/ws/sd1@${ref} ${P}/vol/sd1/data@${ref} ${P}/vol/sd1/cache@${ref}`)
    for (const [d, part] of [["ws/sd1", "ws"], ["vol/sd1/data", "vol-data"], ["vol/sd1/cache", "vol-cache"]]) expect(host.commands).toContain(`zfs clone ${P}/${d}@${ref} ${P}/templates/${ref}-${part}`)
    expect(registry().templates[ref]).toMatchObject({ kind: "disks", volumeDisks: ["workspace", "data", "cache"], volumes })
    // A box from it: its volumes, each cloned from the template's copy.
    host.missing.add(`${P}/ws/sd2`).add(`${P}/vol/sd2`).add(`${P}/vol/sd2/data`).add(`${P}/vol/sd2/cache`)
    host.commands.length = 0
    await fc.create({ sandboxId: "sd2", name: "sd2", image: "i", from: ref, bootstrap: "echo hi", env: { SPUNTO_SANDBOX_TOKEN: "sbx_x" } })
    await until(() => registry().vms["sbx-sd2"].state !== "creating")
    expect(registry().vms["sbx-sd2"]).toMatchObject({ state: "running", volumes })
    expect(host.commands).toContain(`zfs clone -p ${P}/templates/${ref}-vol-data@ready ${P}/vol/sd2/data`)
    expect(host.commands).toContain(`zfs clone -p ${P}/templates/${ref}-ws@ready ${P}/ws/sd2`)
    expect(host.commands.some((c) => c.startsWith("mkfs.ext4"))).toBe(false)
    expect(host.api.filter((c) => c.method === "PUT" && c.path.startsWith("/drives/")).map((c) => c.body.drive_id)).toEqual(["root", "ws", "vol0", "vol1"])
    host.missing.clear()
    host.commands.length = 0
    await fc.deleteTemplate({ ref })
    for (const part of ["root", "ws", "vol-data", "vol-cache"]) expect(host.commands.some((c) => c.startsWith("zfs destroy") && c.includes(`templates/${ref}-${part}`))).toBe(true)
  })

  it("snapshotDisks with disks: only those volumes are kept, the others come out empty; unknown name invalid; root is always taken", async () => {
    seed({ "sbx-sd3": vm("sd3", 94, { volumes }) })
    host.active.add("spunto-fc-sbx-sd3")
    await expect(fc.snapshotDisks({ handle: "sbx-sd3", disks: ["nope"] })).rejects.toMatchObject({ code: "invalid" })
    expect(host.api.length).toBe(0)
    const { ref } = await fc.snapshotDisks({ handle: "sbx-sd3", disks: ["root", "data"] })
    expect(host.commands).toContain(`zfs snapshot ${P}/vms/sbx-sd3-root@${ref} ${P}/vol/sd3/data@${ref}`)
    expect(registry().templates[ref]).toMatchObject({ volumeDisks: ["data"] })
    host.missing.add(`${P}/ws/sd4`).add(`${P}/vol/sd4`).add(`${P}/vol/sd4/data`).add(`${P}/vol/sd4/cache`)
    host.commands.length = 0
    await fc.create({ sandboxId: "sd4", name: "sd4", image: "i", from: ref, bootstrap: "true", env: { SPUNTO_SANDBOX_TOKEN: "sbx_x" } })
    await until(() => registry().vms["sbx-sd4"].state !== "creating")
    expect(host.commands).toContain(`zfs clone -p ${P}/templates/${ref}-vol-data@ready ${P}/vol/sd4/data`)
    expect(host.commands).toContain(`zfs create -p -s -V 2G -o volblocksize=16k ${P}/vol/sd4/cache`)
    expect(host.commands).toContain(`zfs create -p -s -V 5G -o volblocksize=16k ${P}/ws/sd4`)
  })

  it("a box from before volumes: snapshotDisks is what it was; disks: [] leaves its workspace out (a new one in the copy)", async () => {
    seed({ "sbx-sd5": vm("sd5", 95) })
    host.active.add("spunto-fc-sbx-sd5")
    const { ref } = await fc.snapshotDisks({ handle: "sbx-sd5" })
    expect(host.commands).toContain(`zfs snapshot ${P}/vms/sbx-sd5-root@${ref} ${P}/ws/sd5@${ref}`)
    expect(registry().templates[ref]).not.toHaveProperty("volumeDisks")
    const lean = await fc.snapshotDisks({ handle: "sbx-sd5", disks: [] })
    expect(host.commands).toContain(`zfs snapshot ${P}/vms/sbx-sd5-root@${lean.ref}`)
    host.missing.add(`${P}/ws/sd6`)
    host.commands.length = 0
    await fc.create({ sandboxId: "sd6", name: "sd6", image: "i", from: lean.ref, bootstrap: "true", env: { SPUNTO_SANDBOX_TOKEN: "sbx_x" } })
    await until(() => registry().vms["sbx-sd6"].state !== "creating")
    expect(host.commands).toContain(`zfs create -p -s -V 20G -o volblocksize=16k ${P}/ws/sd6`)
    expect(host.commands.some((c) => c.includes(`${lean.ref}-ws`))).toBe(false)
  })
})

describe("Firecracker backend — SPUNTO_FC_SINGLE_DISK_DEFAULT (BAC-393)", () => {
  const P = "default/spunto"
  const input = (id: string, extra: object = {}) => ({ sandboxId: id, name: id, image: "img:s", from: "bld-s1", bootstrap: "true", env: { SPUNTO_SANDBOX_TOKEN: "sbx_x" }, ...extra })
  const seed = (templates: Record<string, unknown> = {}) => {
    writeFileSync(join(STATE, "registry.json"), JSON.stringify({ vms: {}, templates, images: {}, builds: { "bld-s1": { ref: "bld-s1", buildId: "s1", image: "img:s", size: "small", net: 99, state: "ready", phase: "ready", pre: "", post: "", createdAt: "t" } } }))
    _test.restart()
    host.missing.clear()
    host.commands.length = 0
    host.api.length = 0
  }
  const make = async (id: string, extra: object = {}) => {
    await fc.create(input(id, extra))
    await until(() => registry().vms[`sbx-${id}`].state !== "creating")
    return registry().vms[`sbx-${id}`]
  }
  const drives = () => host.api.filter((c) => c.method === "PUT" && c.path.startsWith("/drives/")).map((c) => c.body.drive_id)
  afterEach(() => void delete process.env.SPUNTO_FC_SINGLE_DISK_DEFAULT)

  it("=0: volumes absent is the implicit workspace, as before 0.7", async () => {
    process.env.SPUNTO_FC_SINGLE_DISK_DEFAULT = "0"
    seed()
    host.missing.add(`${P}/ws/sd0`)
    const vm = await make("sd0")
    expect(vm).not.toHaveProperty("volumes")
    expect(drives()).toEqual(["root", "ws"])
  })

  it("the default: volumes absent gives one disk; explicit volumes are as asked", async () => {
    seed()
    host.missing.add(`${P}/ws/sd1`)
    expect((await make("sd1")).volumes).toEqual([])
    expect(drives()).toEqual(["root"])
    expect(host.commands.some((c) => c.startsWith("zfs create") && c.includes("/ws/sd1"))).toBe(false)
    host.api.length = 0
    for (const d of ["ws/sd2"]) host.missing.add(`${P}/${d}`)
    const withWs = await make("sd2", { volumes: [{ name: "workspace", size: 4, mount: "/workspace" }] })
    expect(withWs.volumes).toHaveLength(1)
    expect(drives()).toEqual(["root", "ws"])
  })

  it("a create that takes back a /workspace already here keeps it, a service's rebuild; with none here, previousHandle adds no empty disk", async () => {
    seed()
    // ws/sd3 is on the machine (not "missing"): the box is a rebuild's.
    host.missing.clear()
    await make("sd3")
    expect(registry().vms["sbx-sd3"]).not.toHaveProperty("volumes")
    seed()
    host.missing.add(`${P}/ws/sd4`)
    expect((await make("sd4", { previousHandle: "sbx-sd4" })).volumes).toEqual([])
  })

  it("a zfs that cannot say whether a /workspace is here: the create is refused, not made without it", async () => {
    seed()
    host.failing = /^zfs list -H -o name \S+\/ws\/sd6$/
    try {
      await expect(fc.create(input("sd6"))).rejects.toThrow(/zfs list/)
      expect(registry().vms["sbx-sd6"]).toBeUndefined()
    } finally {
      host.failing = null
    }
  })

  it("a copy keeps what its template has (a box from before: its workspace)", async () => {
    seed({ "tpl-sd": { ref: "tpl-sd", handle: "sbx-src", size: "small", kind: "disks", state: "ready", vmstate: "", mem: "", kernel: KERNEL_ID, createdAt: "t" } })
    host.missing.add(`${P}/ws/sd5`)
    const vm = await make("sd5", { from: "tpl-sd" })
    expect(vm).not.toHaveProperty("volumes")
    expect(host.commands).toContain(`zfs clone ${P}/templates/tpl-sd-ws@ready ${P}/ws/sd5`)
  })
})
