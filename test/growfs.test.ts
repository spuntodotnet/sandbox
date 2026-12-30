import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { _test, checkGrowfs, GROWFS, growfsFor, growfsPreamble } from "../src/engine"
import { GROWFS_GZ_B64 } from "../src/engine/growfs.bin"

// What it does to a filesystem is only seen on a real machine: scripts/e2e/growfs.sh.
const box = (bootstrap: string): any => ({ handle: "h", sandboxId: "s", name: "Box", size: "default", image: "i", net: 1, env: {}, bootstrap, state: "running", volumes: [{ name: "data", sizeGb: 1, mount: "/data", persist: "box" }] })

describe("a box's growfs", () => {
  beforeEach(() => void delete process.env.SPUNTO_FC_GUEST_GROWFS)
  afterEach(() => void (process.env.SPUNTO_FC_GUEST_GROWFS = "0"))

  it("is what growfs/ builds: the pinned sha256, and the bytes the engine carries", () => {
    expect(readFileSync(join(import.meta.dirname, "../growfs/growfs.sha256"), "utf8").split(/\s+/)[0]).toBe(GROWFS.sha256)
    expect(checkGrowfs()).toBeUndefined()
    expect(checkGrowfs(GROWFS_GZ_B64, "0".repeat(64))).toMatch(/^sha256 [0-9a-f]{64}, expected 0+$/)
    expect(checkGrowfs("bm90IGd6aXA=")).toBeTruthy()
  })

  it("is a valid shell script that goes to the background and stays out of the box's disk", () => {
    const text = growfsPreamble()
    for (const sh of ["sh", "bash"]) expect(spawnSync(sh, ["-n"], { input: text }).status).toBe(0)
    expect(text).toMatch(/2>&1 &\n$/)
    expect(text).toContain("D=/run/spunto\n")
    expect(text).toContain(GROWFS.sha256)
  })

  it("comes after the volumes' mounts and before the caller's bootstrap, at every boot and load; SPUNTO_FC_GUEST_GROWFS=0 leaves it out", () => {
    const vm = box("echo hello")
    const text = (o?: object) => Buffer.from(_test.mmdsData(vm, o).spunto.bootstrap, "base64").toString()
    for (const o of [undefined, { resume: true }, { reidentify: true }]) expect(text(o)).toMatch(/^# spunto volumes\n[\s\S]*\n# spunto growfs\n[\s\S]*\necho hello$/)
    process.env.SPUNTO_FC_GUEST_GROWFS = "0"
    expect(text()).not.toContain("growfs")
    expect(_test.mmdsData(vm).spunto).not.toHaveProperty("growfs")
  })

  it("travels beside the bootstrap, not in it: the binary at /spunto/growfs, a short preamble that fetches it", () => {
    const { spunto } = _test.mmdsData(box("echo hello")) as any
    expect(checkGrowfs(spunto.growfs)).toBeUndefined()
    expect(growfsPreamble()).toContain("GET /spunto/growfs HTTP/1.0")
    expect(Buffer.byteLength(growfsPreamble())).toBeLessThan(2_000)
  })

  // One argument of `sh -c` in the guest: 131 071 bytes, and past them the box has no agent.
  it("leaves itself out of a bootstrap it would make too long, counted in bytes, and says so", () => {
    const said = vi.spyOn(console, "error").mockImplementation(() => {})
    const got = (script: string) => {
      const { spunto } = _test.mmdsData(box(script)) as any
      const text = Buffer.from(spunto.bootstrap, "base64")
      expect(text.toString().endsWith(script)).toBe(true)
      expect(text.toString().includes("# spunto growfs")).toBe("growfs" in spunto)
      return { size: text.length, growfs: "growfs" in spunto }
    }
    const room = 120_000 - got("").size
    expect(got("#".repeat(room))).toEqual({ size: 120_000, growfs: true })
    expect(said).not.toHaveBeenCalled()
    const over = got("#".repeat(room + 1))
    expect(over.growfs).toBe(false)
    expect(over.size).toBeLessThan(120_001)
    expect(said).toHaveBeenCalledWith("[firecracker] h: boots without growfs, no room for it in its bootstrap")
    expect(got("é".repeat(room / 2 + 1)).growfs).toBe(false)
    said.mockRestore()
  })

  it("leaves itself out of a full MMDS, and says so", () => {
    const said = vi.spyOn(console, "error").mockImplementation(() => {})
    expect(growfsFor("h", "", 1_000)).toBeDefined()
    expect(growfsFor("h", "", 4_194_304 - 80_000)).toBeUndefined()
    expect(said).toHaveBeenCalledWith("[firecracker] h: boots without growfs, no room for it in its MMDS")
    said.mockRestore()
  })
})
