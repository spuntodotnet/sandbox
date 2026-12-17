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
  it("says oom_killed for systemd's verdict, the cgroup counter, or a SIGKILL", () => {
    expect(stopReasonOf({ result: "oom-kill" })).toBe("oom_killed")
    expect(stopReasonOf({ result: "signal", code: "killed", status: "SEGV", oomKills: 1 })).toBe("oom_killed")
    expect(stopReasonOf({ result: "signal", code: "killed", status: "KILL" })).toBe("oom_killed")
    expect(stopReasonOf({ result: "exit-code", code: "exited", status: "137" })).toBe("oom_killed")
  })
  it("says nothing otherwise", () => {
    expect(stopReasonOf({ result: "signal", code: "killed", status: "SEGV", oomKills: 0 })).toBeUndefined()
    expect(stopReasonOf({ result: "exit-code", code: "exited", status: "1" })).toBeUndefined()
  })
})
