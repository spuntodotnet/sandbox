import { describe, expect, it } from "vitest"
import { memAvailableOf, oomKillsOf, parseMemoryEvents, stopReasonOf } from "../src/engine/oom"

describe("memory.events and meminfo", () => {
  it("parses the counters, oom_kill included", () => {
    const t = "low 0\nhigh 0\nmax 12\noom 3\noom_kill 2\noom_group_kill 0\n"
    expect(parseMemoryEvents(t)).toMatchObject({ max: 12, oom: 3, oom_kill: 2 })
    expect(oomKillsOf(t)).toBe(2)
    expect(oomKillsOf("")).toBe(0)
    expect(oomKillsOf("garbage\nmax x\n")).toBe(0)
  })
  it("reads MemAvailable in bytes, undefined when absent", () => {
    expect(memAvailableOf("MemTotal: 100 kB\nMemAvailable:   2048 kB\n")).toBe(2048 * 1024)
    expect(memAvailableOf("MemTotal: 100 kB\n")).toBeUndefined()
  })
})

describe("stopReasonOf", () => {
  it("says oom_killed only on a proof: systemd's verdict or the cgroup counter", () => {
    expect(stopReasonOf({ result: "oom-kill" })).toBe("oom_killed")
    expect(stopReasonOf({ result: "signal", code: "killed", status: "SEGV", oomKills: 1 })).toBe("oom_killed")
    expect(stopReasonOf({ result: "signal", code: "killed", status: "KILL", oomKills: 2 })).toBe("oom_killed")
  })
  it("says nothing for a SIGKILL / exit 137 alone (kill -9, a stop's timeout), nor otherwise", () => {
    expect(stopReasonOf({ result: "signal", code: "killed", status: "KILL" })).toBeUndefined()
    expect(stopReasonOf({ result: "signal", code: "killed", status: "KILL", oomKills: 0 })).toBeUndefined()
    expect(stopReasonOf({ result: "timeout", code: "killed", status: "KILL", oomKills: 0 })).toBeUndefined()
    expect(stopReasonOf({ result: "exit-code", code: "exited", status: "137" })).toBeUndefined()
    expect(stopReasonOf({ result: "signal", code: "killed", status: "SEGV", oomKills: 0 })).toBeUndefined()
    expect(stopReasonOf({ result: "exit-code", code: "exited", status: "1" })).toBeUndefined()
  })
})
