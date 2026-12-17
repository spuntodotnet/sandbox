import { beforeEach, describe, expect, it, vi } from "vitest"

let show = ""
vi.mock("../src/engine/host-commands", async (orig) => ({
  ...(await orig<typeof import("../src/engine/host-commands")>()),
  run: vi.fn(async () => {
    if (show === "THROW") throw new Error("systemctl failed")
    return show
  }),
}))

import { memoryNow, sliceMaxMb } from "../src/engine"

const maxMb = async () => sliceMaxMb((await memoryNow()).sliceMax)

describe("vmsSliceMaxMb (MemoryMax of vms.slice)", () => {
  beforeEach(() => {
    show = ""
  })

  it("gives a normal ceiling in MiB: 124554051584 bytes is 118784", async () => {
    show = "MemoryMax=124554051584\nMemoryCurrent=1073741824\nControlGroup=/vms.slice\n"
    expect(await maxMb()).toBe(118784)
  })

  it("is absent when the ceiling is infinity", async () => {
    show = "MemoryMax=infinity\nMemoryCurrent=1073741824\nControlGroup=/vms.slice\n"
    expect(await maxMb()).toBeUndefined()
  })

  it("is absent when unset, empty or unreadable", async () => {
    show = "MemoryCurrent=1\n"
    expect(await maxMb()).toBeUndefined()
    show = "MemoryMax=[not set]\n"
    expect(await maxMb()).toBeUndefined()
    show = "THROW"
    expect(await maxMb()).toBeUndefined()
  })

  it("never turns a missing ceiling into 0 or null", () => {
    expect(sliceMaxMb(undefined)).toBeUndefined()
    expect(sliceMaxMb(Infinity)).toBeUndefined()
    expect(sliceMaxMb(0)).toBeUndefined()
    expect(sliceMaxMb(124554051584)).toBe(118784)
  })
})
