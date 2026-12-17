import { execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, writeFileSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { _test } from "../src/engine"
import { DEFAULT_PAGE_REPORTING_ORDER, idleReclaimCooldown, idleReclaimEvery, idleReclaimFloorMib, idleReclaimOf, RECLAIM_LINE, kernelArgs, pageReportingOrder } from "../src/engine"

const KEYS = ["SPUNTO_FC_PAGE_REPORTING_ORDER", "SPUNTO_FC_FREE_PAGE_REPORTING", "SPUNTO_FC_KERNEL_EXTRA_ARGS"]
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]))
afterEach(() => {
  for (const k of KEYS) saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k])
})

describe("page_reporting_order on the kernel's command line", () => {
  it("is 5 for every box by default, spelled as a built-in module's parameter", () => {
    for (const k of KEYS) delete process.env[k]
    expect(DEFAULT_PAGE_REPORTING_ORDER).toBe(5)
    const args = kernelArgs()
    expect(args.split(" ")).toContain("page_reporting.page_reporting_order=5")
    // The unpacker's and the builders' boxes get it too (one place builds the line).
    expect(kernelArgs({ init: "/init", readOnly: true, args: ["img"] })).toContain("page_reporting.page_reporting_order=5")
  })

  it("follows SPUNTO_FC_PAGE_REPORTING_ORDER (0 to 10), anything else is the default", () => {
    const order = (v: string) => {
      process.env.SPUNTO_FC_PAGE_REPORTING_ORDER = v
      return kernelArgs().match(/page_reporting\.page_reporting_order=(\S+)/)?.[1]
    }
    expect(order("9")).toBe("9")
    expect(order("0")).toBe("0")
    expect(order("10")).toBe("10")
    expect(order(" 3 ")).toBe("3")
    for (const bad of ["", "11", "-1", "5.5", "five", "5 init=/bin/sh", "05"]) expect(order(bad)).toBe("5")
    expect(pageReportingOrder(undefined)).toBe(5)
  })

  it("is left out when free page reporting is off (no balloon to report to)", () => {
    process.env.SPUNTO_FC_FREE_PAGE_REPORTING = "0"
    expect(kernelArgs()).not.toContain("page_reporting")
  })

  it("keeps the rest of the line: the root, the address, init and its arguments, the extra arguments", () => {
    process.env.SPUNTO_FC_KERNEL_EXTRA_ARGS = "foo=bar"
    const args = kernelArgs()
    expect(args).toMatch(/^console=ttyS0 reboot=k panic=1 pci=off quiet /)
    expect(args).toContain("root=/dev/vda rw")
    expect(args).toContain("foo=bar")
    expect(args.endsWith("init=/.spunto/tini -- /.spunto/init")).toBe(true)
  })
})

describe("idle reclaim of the guest's page cache", () => {
  it("is off unless SPUNTO_FC_IDLE_RECLAIM is a number of seconds (60 at least)", () => {
    expect(idleReclaimEvery(undefined)).toBe(0)
    expect(idleReclaimEvery("")).toBe(0)
    expect(idleReclaimEvery("0")).toBe(0)
    expect(idleReclaimEvery("on")).toBe(0)
    expect(idleReclaimEvery("-5")).toBe(0)
    expect(idleReclaimEvery("5")).toBe(60)
    expect(idleReclaimEvery("600")).toBe(600)
    expect(idleReclaimFloorMib(undefined)).toBe(512)
    expect(idleReclaimFloorMib("2048")).toBe(2048)
    expect(idleReclaimFloorMib("x; rm -rf /")).toBe(512)
    expect(idleReclaimCooldown(undefined)).toBe(1800)
    expect(idleReclaimCooldown("0")).toBe(0)
    expect(idleReclaimCooldown("300")).toBe(300)
    expect(idleReclaimCooldown("soon; reboot")).toBe(1800)
    expect(idleReclaimOf({ every: 0 })).toBe("")
  })

  it("is a valid shell script", () => {
    const dir = mkdtempSync(join(tmpdir(), "reclaim-"))
    const f = join(dir, "s.sh")
    writeFileSync(f, idleReclaimOf({ every: 600, floorMib: 512 }))
    execFileSync("sh", ["-n", f])
    expect(readFileSync(f, "utf8")).toContain("sleep 600")
    expect(readFileSync(f, "utf8")).toContain("-ge 524288")
  })

  // The script's paths are the box's; here they point to files of a temporary directory. The stub
  // busybox makes `sleep` return `sleeps` times then fail (the loop ends), recording its arguments.
  const sandbox = (opts: { loadavg?: string; fileKb?: number; dirtyKb?: number; proc?: boolean; sleeps?: number; cooldown?: number; pid?: string } = {}) => {
    const { loadavg = "0.02", fileKb = 400_000, dirtyKb = 100, proc = true, sleeps = 1, cooldown = 1800 } = opts
    const dir = mkdtempSync(join(tmpdir(), "reclaim-"))
    if (proc) {
      writeFileSync(join(dir, "loadavg"), `${loadavg} 0.10 0.05 1/100 1234\n`)
      writeFileSync(join(dir, "meminfo"), `MemTotal: 4000000 kB\nActive(file): ${fileKb} kB\nInactive(file): ${fileKb} kB\nDirty: ${dirtyKb} kB\nWriteback: 0 kB\nCached: 1 kB\nShmem: 9 kB\n`)
      writeFileSync(join(dir, "drop"), "")
      writeFileSync(join(dir, "uptime"), "1234.56 4000.00\n")
    }
    writeFileSync(join(dir, "sleeps"), "")
    // Not a real sync: it must never be asked for.
    writeFileSync(
      join(dir, "bb"),
      `#!/bin/sh\ncase $1 in\n sleep) echo "$2" >> ${dir}/sleeps; [ "$(wc -l < ${dir}/sleeps)" -gt ${sleeps} ] && exit 1; exit 0 ;;\n sync) echo sync >> ${dir}/synced ;;\n sh) shift; exec sh "$@" ;;\n cat) shift; exec cat "$@" ;;\n mkdir) ;;\nesac\n`,
      { mode: 0o755 },
    )
    if (opts.pid) writeFileSync(join(dir, "reclaim.pid"), opts.pid)
    const src = idleReclaimOf({ every: 60, floorMib: 512, cooldown })
      .replace("B=/.spunto/busybox", `B=${dir}/bb`)
      .replace("P=/run/spunto/reclaim.pid", `P=${dir}/reclaim.pid`)
      .replaceAll("/proc/loadavg", `${dir}/loadavg`)
      .replaceAll("/proc/meminfo", `${dir}/meminfo`)
      .replaceAll("/proc/uptime", `${dir}/uptime`)
      .replaceAll("/dev/console", `${dir}/console`)
      .replace("/proc/sys/vm/drop_caches", `${dir}/drop`)
      .replace(") < /dev/null >> /var/log/spunto-bootstrap.log 2>&1 &", `) < /dev/null >> ${dir}/log 2>&1`)
    writeFileSync(join(dir, "s.sh"), src)
    const go = () => execFileSync("sh", ["-c", 'sh "$0"; true', join(dir, "s.sh")], { timeout: 10_000 }) // the stub ends the loop by failing a sleep: its status is not the point
    const read = (f: string) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), "utf8").trim() : "")
    return { dir, go, read }
  }
  const run = (o: Parameters<typeof sandbox>[0]) => {
    const b = sandbox(o)
    b.go()
    return b.read("drop")
  }

  it("drops the clean cache of an idle box that holds more than the floor, with no sync", () => {
    const b = sandbox()
    b.go()
    expect(b.read("drop")).toBe("1") // 800 MB of file pages
    expect(b.read("synced")).toBe("")
  })
  it("leaves a busy box alone", () => {
    expect(run({ loadavg: "0.45" })).toBe("")
    expect(run({ loadavg: "1.00" })).toBe("")
  })
  it("leaves a small cache alone", () => {
    expect(run({ loadavg: "0.00", fileKb: 100_000 })).toBe("") // 200 MB of file pages, tmpfs and shared memory not counted
  })
  it("leaves a box that is still writing (Dirty + Writeback high) alone", () => {
    expect(run({ dirtyKb: 200_000 })).toBe("")
    expect(run({ dirtyKb: 1_000 })).toBe("1")
  })
  it("logs a line at start and one per drop (cache size, load)", () => {
    const b = sandbox()
    b.go()
    const log = b.read("log").split("\n")
    expect(log[0]).toMatch(/^\[spunto-reclaim\] started: every 60s, floor 512 MiB, cooldown 1800s, pid \d+$/)
    expect(log[1]).toMatch(/^\[spunto-reclaim\] box=\S+ freed=0MiB file_before=781MiB file_after=781MiB took=0ms$/)
    expect(log[2]).toMatch(/dirty 0 MiB, load 0\.02/)
    expect(log).toHaveLength(3)
    // The pass line also goes to the box's console (the host's journal for the unit).
    expect(b.read("console")).toBe(log[1])
    // Nothing to say when it does nothing.
    const quiet = sandbox({ loadavg: "0.9" })
    quiet.go()
    expect(quiet.read("log").split("\n")).toHaveLength(1)
  })
  it("formats one line per pass: box, MiB freed (Active+Inactive file before/after), duration in ms", () => {
    const line = execFileSync("sh", ["-c", `t0=1234.56 t1=1235.01 f=2097152 g=524288; ${RECLAIM_LINE}`], { encoding: "utf8" }).trim()
    expect(line).toMatch(/^\[spunto-reclaim\] box=\S+ freed=1536MiB file_before=2048MiB file_after=512MiB took=450ms$/)
  })
  it("waits the cooldown after a drop (a CI job between two steps looks idle), not after a look that did nothing", () => {
    const b = sandbox({ sleeps: 2 })
    b.go()
    expect(b.read("sleeps").split("\n")).toEqual(["60", "1800", "60"])
    const idle = sandbox({ loadavg: "0.9", sleeps: 2 })
    idle.go()
    expect(idle.read("sleeps").split("\n")).toEqual(["60", "60", "60"])
    const none = sandbox({ cooldown: 0, sleeps: 1 })
    none.go()
    expect(none.read("sleeps").split("\n")).toEqual(["60", "60"])
  })
  it("keeps going when /proc is not there (the look is skipped, then the next)", () => {
    const b = sandbox({ proc: false, sleeps: 3 })
    b.go()
    expect(b.read("sleeps").split("\n")).toHaveLength(4) // the loop outlived three failed looks
    expect(b.read("drop")).toBe("")
  })
  it("starts none when the bootstrap runs again and the first loop is alive; replaces a dead one", () => {
    const first = sandbox()
    first.go()
    const pid = first.read("reclaim.pid")
    expect(pid).toMatch(/^\d+$/)
    // The loop lives: a sleeper whose pid is in the file.
    const live = sandbox({ pid: String(process.pid) })
    live.go()
    expect(live.read("log")).toBe("")
    expect(live.read("sleeps")).toBe("")
    expect(live.read("reclaim.pid")).toBe(String(process.pid))
    // A pid that is gone (a restored or crashed box): a new loop starts and takes the file.
    const dead = sandbox({ pid: "999999" })
    dead.go()
    expect(dead.read("log")).toContain("started")
    expect(dead.read("reclaim.pid")).not.toBe("999999")
  })
})

const vm = (volumes?: { name: string; sizeGb: number; mount: string; persist: "box" | "keep" }[]): any => ({
  handle: "h", sandboxId: "sbx1", name: "Box", size: "default", image: "i", net: 1, env: { A: "b" }, bootstrap: "echo hello", state: "running", ...(volumes ? { volumes } : {}),
})

describe("the preamble of the bootstrap in MMDS (mmdsData)", () => {
  it("carries the volumes' mounts, then the reclaim loop, then the caller's bootstrap", () => {
    process.env.SPUNTO_FC_IDLE_RECLAIM = "300"
    try {
      const data = _test.mmdsData(vm([{ name: "data", sizeGb: 1, mount: "/data", persist: "box" }])).spunto
      const text = Buffer.from(data.bootstrap, "base64").toString()
      expect(text.indexOf("# spunto volumes")).toBeGreaterThanOrEqual(0)
      expect(text.indexOf("# spunto volumes")).toBeLessThan(text.indexOf("# spunto idle reclaim"))
      expect(text.endsWith("echo hello")).toBe(true)
      expect(text.indexOf("# spunto idle reclaim")).toBeLessThan(text.indexOf("echo hello"))
    } finally {
      delete process.env.SPUNTO_FC_IDLE_RECLAIM
    }
    const off = Buffer.from(_test.mmdsData(vm()).spunto.bootstrap, "base64").toString()
    expect(off).toBe("echo hello")
  })
})
