import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it, vi } from "vitest"
import { pauseWriteRate, runPaced, timeoutFor } from "../src/engine/throttle"

const dir = mkdtempSync(join(tmpdir(), "throttle-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe("how fast a pause writes", () => {
  it("SPUNTO_FC_PAUSE_WRITE_MB_S: 0 without it, or when it is no rate (said)", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    expect([pauseWriteRate(undefined), pauseWriteRate(""), pauseWriteRate("0"), pauseWriteRate(" 150 "), pauseWriteRate("12.5")]).toEqual([0, 0, 0, 150, 12.5])
    expect([pauseWriteRate("-1"), pauseWriteRate("fast")]).toEqual([0, 0])
    expect(warn).toHaveBeenCalledTimes(2)
    warn.mockRestore()
  })

  it("a slow pause gets the time its size takes", () => {
    expect(timeoutFor(600_000, 16e9, 0)).toBe(600_000)
    expect(timeoutFor(600_000, 16e9, 10)).toBe(600_000 + 3_200_000)
  })

  // The real thing: a real process, stopped and let go again. It writes a MB at a time, 2 ms apart: a `cp` of 40 MB can be over
  // before the first look.
  const copy = (from: string, to: string) =>
    ["-e", `const fs = require("node:fs"), b = fs.readFileSync(${JSON.stringify(from)}), fd = fs.openSync(${JSON.stringify(to)}, "w"), nap = new Int32Array(new SharedArrayBuffer(4))
for (let i = 0; i < b.length; i += 1e6) { fs.writeSync(fd, b, i, 1e6); Atomics.wait(nap, 0, 0, 2) }`]
  it.runIf(process.platform === "linux")("holds a copy to its rate, and the copy is whole", async () => {
    const from = join(dir, "from")
    writeFileSync(from, Buffer.alloc(40e6, "spunto"))
    const t0 = performance.now()
    await runPaced(process.execPath, copy(from, join(dir, "to")), 40, 30_000)
    const ms = performance.now() - t0
    expect(ms).toBeGreaterThan(400) // 1 s at 40 MB/s, less the half second it may catch up and the last burst
    expect(readFileSync(join(dir, "to")).equals(readFileSync(from))).toBe(true)
  })

  it.runIf(process.platform === "linux")("let go in the middle, even while it is stopped, the copy goes on at full speed", async () => {
    const from = join(dir, "from3")
    writeFileSync(from, Buffer.alloc(40e6, "spunto"))
    const asked = new AbortController()
    setTimeout(() => asked.abort(), 400)
    const t0 = performance.now()
    await runPaced(process.execPath, copy(from, join(dir, "to3")), 1, 60_000, asked.signal) // 40 s at 1 MB/s
    expect(performance.now() - t0).toBeGreaterThan(350)
    expect(performance.now() - t0).toBeLessThan(5_000)
    expect(readFileSync(join(dir, "to3")).equals(readFileSync(from))).toBe(true)
  })

  it.runIf(process.platform === "linux")("says why a command failed, and ends one that takes too long even while it is stopped", async () => {
    await expect(runPaced("cp", [join(dir, "nothing"), join(dir, "to2")], 10, 30_000)).rejects.toThrow(/nothing/)
    await expect(runPaced("sleep", ["30"], 10, 300)).rejects.toThrow()
  })
})
