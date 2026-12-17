import { execFileSync } from "node:child_process"
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { DEFAULT_PAGE_REPORTING_ORDER, idleReclaimEvery, idleReclaimFloorMib, idleReclaimOf, kernelArgs, pageReportingOrder } from "../src/engine"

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

  // The script's paths are the box's; here they point to files of a temporary directory, and `sleep`,
  // `sync` are replaced by a stub that makes the loop run once.
  const run = (loadavg: string, fileKb: number) => {
    const dir = mkdtempSync(join(tmpdir(), "reclaim-"))
    writeFileSync(join(dir, "loadavg"), `${loadavg} 0.10 0.05 1/100 1234\n`)
    writeFileSync(join(dir, "meminfo"), `MemTotal: 4000000 kB\nActive(file): ${fileKb} kB\nInactive(file): ${fileKb} kB\nCached: 1 kB\nShmem: 9 kB\n`)
    writeFileSync(join(dir, "drop"), "")
    // A stub busybox: the first `sleep` returns, the second fails (the loop ends); `sync` does nothing.
    writeFileSync(join(dir, "bb"), `#!/bin/sh\ncase $1 in sleep) [ -e ${dir}/slept ] && exit 1; : > ${dir}/slept ;; sync) ;; esac\n`, { mode: 0o755 })
    const src = idleReclaimOf({ every: 60, floorMib: 512 })
      .replace("B=/.spunto/busybox", `B=${dir}/bb`)
      .replace("/proc/loadavg", `${dir}/loadavg`)
      .replace("/proc/meminfo", `${dir}/meminfo`)
      .replace("/proc/sys/vm/drop_caches", `${dir}/drop`)
      .replace(") < /dev/null > /dev/null 2>&1 &", ")")
    writeFileSync(join(dir, "s.sh"), src)
    execFileSync("sh", [join(dir, "s.sh")], { timeout: 10_000 })
    return readFileSync(join(dir, "drop"), "utf8").trim()
  }

  it("drops the clean cache of an idle box that holds more than the floor", () => {
    expect(run("0.02", 400_000)).toBe("1") // 800 MB of file pages
  })
  it("leaves a busy box alone", () => {
    expect(run("0.45", 400_000)).toBe("")
    expect(run("1.00", 400_000)).toBe("")
  })
  it("leaves a small cache alone", () => {
    expect(run("0.00", 100_000)).toBe("") // 200 MB of file pages, tmpfs and shared memory not counted
  })
})
