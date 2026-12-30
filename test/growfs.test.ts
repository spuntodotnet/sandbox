import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { _test, checkGrowfs, GROWFS, growfsOf } from "../src/engine"
import { GROWFS_GZ_B64 } from "../src/engine/growfs.bin"

// What it does to a filesystem is only seen on a real machine: scripts/e2e/growfs.sh.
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
    const text = growfsOf()
    for (const sh of ["sh", "bash"]) expect(spawnSync(sh, ["-n"], { input: text }).status).toBe(0)
    expect(text).toMatch(/2>&1 &\n$/)
    expect(text).toContain("D=/run/spunto\n")
    expect(text).toContain(GROWFS.sha256)
  })

  it("comes after the volumes' mounts and before the caller's bootstrap, at every boot and load; SPUNTO_FC_GUEST_GROWFS=0 leaves it out", () => {
    const vm: any = { handle: "h", sandboxId: "s", name: "Box", size: "default", image: "i", net: 1, env: {}, bootstrap: "echo hello", state: "running", volumes: [{ name: "data", sizeGb: 1, mount: "/data", persist: "box" }] }
    const text = (o?: object) => Buffer.from(_test.mmdsData(vm, o).spunto.bootstrap, "base64").toString()
    for (const o of [undefined, { resume: true }, { reidentify: true }]) expect(text(o)).toMatch(/^# spunto volumes\n[\s\S]*\n# spunto growfs\n[\s\S]*\necho hello$/)
    process.env.SPUNTO_FC_GUEST_GROWFS = "0"
    expect(text()).not.toContain("growfs")
  })
})
