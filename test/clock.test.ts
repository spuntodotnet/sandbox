import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { _test, CLOCK_PERL, clockSyncEvery, clockSyncOf } from "../src/engine"

describe("a box's clock", () => {
  it("is off unless SPUNTO_FC_CLOCK_SYNC is a number of seconds (60 at least)", () => {
    for (const off of [undefined, "", "0", "yes", "-5", "1.5", "300; reboot"]) expect(clockSyncEvery(off)).toBe(0)
    expect(clockSyncEvery("300")).toBe(300)
    expect(clockSyncEvery("5")).toBe(60)
    expect(clockSyncOf(0)).toBe("")
  })

  it("is perl that compiles, quoted whole in a valid shell script", () => {
    expect(CLOCK_PERL).not.toContain("'")
    expect(spawnSync("perl", ["-wc", "-e", CLOCK_PERL], { encoding: "utf8" }).stderr).toBe("-e syntax OK\n")
    expect(spawnSync("sh", ["-n"], { input: clockSyncOf(300) }).status).toBe(0)
  })

  it("comes before the caller's bootstrap, and only when asked for", () => {
    const vm: any = { handle: "h", sandboxId: "s", name: "Box", size: "default", image: "i", net: 1, env: {}, bootstrap: "echo hello", state: "running" }
    const text = () => Buffer.from(_test.mmdsData(vm).spunto.bootstrap, "base64").toString()
    expect(text()).toBe("echo hello")
    process.env.SPUNTO_FC_CLOCK_SYNC = "300"
    try {
      expect(text()).toMatch(/^# spunto clock\n[\s\S]*\necho hello$/)
    } finally {
      delete process.env.SPUNTO_FC_CLOCK_SYNC
    }
  })

  // The shell alone: `perl` is a stub that records its mode and answers `code`, `sleep` returns `sleeps` times.
  // `looks`: of 1800 s, in steps of 10 s. `on`: shell run at the start of a sleep, `$n` its number.
  const box = ({ perl = true, code = 0, looks = 3, sleeps = looks * 180, on = "" }: { perl?: boolean; code?: number; looks?: number; sleeps?: number; on?: string } = {}) => {
    const dir = mkdtempSync(join(tmpdir(), "clock-"))
    const bin = (f: string, s: string) => writeFileSync(join(dir, f), `#!/bin/sh\n${s}\n`, { mode: 0o755 })
    bin("bb", `case $1 in\n sleep) echo "$2" >> ${dir}/sleeps; n=$(wc -l < ${dir}/sleeps); ${on}\n [ "$n" -le ${sleeps} ] ;;\n *) exec "$@" ;;\nesac`)
    if (perl) bin("perl", `echo "$3" >> ${dir}/calls; echo "+0.200 s: $3"; [ "$3" = set ] || exit ${code}`)
    const src = clockSyncOf(1800).replaceAll("/.spunto/busybox", `${dir}/bb`).replaceAll("/run/spunto", dir).replaceAll("/etc/hosts", `${dir}/hosts`).replaceAll("/dev/console", `${dir}/console`)
      .replaceAll("/var/log/spunto-bootstrap.log", `${dir}/log`)
      .replace("command -v perl", `command -v ${dir}/perl`).replaceAll('$(perl -e', `$(${dir}/perl -e`)
      .replace("\n) &\n", "\n)\n") // the loop in the foreground
    const go = () => execFileSync("sh", ["-c", `${src}\necho done`], { encoding: "utf8", timeout: 10_000 })
    const read = (f: string) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), "utf8").trim().split("\n") : [])
    return { dir, go, read }
  }

  it("is set once per boot, then slewed at every look; the caller's bootstrap goes on", () => {
    const b = box()
    expect(b.go()).toBe("done\n")
    expect(b.read("calls")).toEqual(["set", "slew", "slew", "slew"])
    expect(b.read("sleeps")[0]).toBe("10")
    expect(b.read("log")).toEqual(["[spunto-clock] +0.200 s: set"])
    expect(b.read("console")).toEqual(b.read("log"))
    // The bootstrap started again: never set a second time.
    writeFileSync(join(b.dir, "sleeps"), "")
    b.go()
    expect(b.read("calls").filter((c) => c === "set")).toHaveLength(1)
  })

  it("has one loop: a bootstrap started again leaves the one alive", () => {
    const b = box()
    writeFileSync(join(b.dir, "clock.pid"), String(process.pid))
    b.go()
    expect(b.read("calls")).toEqual(["set"])
  })

  it("says it is far off once an hour, not at every look", () => {
    const b = box({ code: 2, looks: 5 }) // every 30 min
    b.go()
    expect(b.read("log").filter((l) => l.endsWith("slew"))).toHaveLength(3)
  })

  it("is left as it was without perl, said once", () => {
    const b = box({ perl: false })
    expect(b.go()).toBe("done\n")
    b.go()
    expect(b.read("log")).toEqual(["[spunto-clock] kept: no perl in this image"])
    expect(b.read("sleeps")).toEqual([])
  })

  // What the init does at a resume: the time in `resumed-at`, the clock, then /etc/hosts.
  const resumed = (at: string) => `echo ${at} > $D/resumed-at; touch -d "1 hour ago" $D/resumed-at`

  it("is set once after a resume, when the init is done with it, then slewed again", () => {
    const b = box({ sleeps: 200, on: `D=$(dirname "$0"); [ $n = 5 ] && { ${resumed("12.5")}; }; [ $n = 7 ] && touch $D/hosts` })
    b.go()
    // At the 5th and the 6th look the init is still at it; 1800 s then start over.
    expect(b.read("calls")).toEqual(["set", "set", "slew"])
    expect(b.read("log")).toEqual(["[spunto-clock] +0.200 s: set", "[spunto-clock] resumed: +0.200 s: set"])
    // Each resume has its own.
    const two = box({ sleeps: 30, on: `D=$(dirname "$0"); [ $n = 5 ] && { ${resumed("12.5")}; touch $D/hosts; }; [ $n = 15 ] && { ${resumed("80.1")}; touch $D/hosts; }` })
    two.go()
    expect(two.read("calls")).toEqual(["set", "set", "set"])
  })

  it("does not wait for an init that never says it is done: four looks", () => {
    const b = box({ sleeps: 8, on: `D=$(dirname "$0"); [ $n = 5 ] && { ${resumed("12.5")}; }` })
    b.go()
    expect(b.read("calls")).toEqual(["set", "set"])
    const short = box({ sleeps: 7, on: `D=$(dirname "$0"); [ $n = 5 ] && { ${resumed("12.5")}; }` })
    short.go()
    expect(short.read("calls")).toEqual(["set"])
  })

  it("a loop started after a resume leaves that one alone", () => {
    const b = box({ sleeps: 10 })
    writeFileSync(join(b.dir, "resumed-at"), "12.5\n")
    b.go()
    expect(b.read("calls")).toEqual(["set"])
  })
})
