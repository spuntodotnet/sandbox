import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

// What the guest's `sync` does to a disk is only seen on a real machine: scripts/e2e/snapshot-sync.sh.
const calls = vi.hoisted(() => ({ order: [] as string[], agent: (async () => ({ code: 0 })) as () => Promise<{ code: number }> }))
vi.mock("../src/engine", async (original) => {
  const m = await original<typeof import("../src/engine")>()
  const copy = (name: string) => async () => (calls.order.push(name), { ref: name })
  return { ...m, engine: { ...m.engine, snapshotDisks: copy("disks"), fork: copy("memory"), templateStatus: async () => ({ state: "ready" as const }) } }
})
vi.mock("../src/daemon/agent", () => ({
  dialAgent: () => new PassThrough(),
  waitAgent: async () => ({ code: 0 }),
  agentRequest: async (_h: string, _id: string, hello: { cmd?: string[] }) => (calls.order.push(hello.cmd!.join(" ")), calls.agent()),
}))
process.env.SBX_STATE_DIR = mkdtempSync(join(tmpdir(), "sbx-sync-"))
const { db } = await import("../src/daemon/store")
const { snapshot } = await import("../src/daemon/service")

const SYNC = "/.spunto/busybox sync"
beforeEach(() => {
  calls.order.length = 0
  db().sandboxes.b1 = { id: "b1", name: "b1", image: "i", size: "small", env: {}, createdAt: "t" }
})
afterEach(() => void vi.useRealTimers())

it("a snapshot of the disks: the guest syncs first; one with its memory needs none", async () => {
  calls.agent = async () => ({ code: 0 })
  expect(await snapshot("b1", { memory: false })).toMatchObject({ kind: "disks", synced: true })
  expect(calls.order).toEqual([SYNC, "disks"])
  calls.order.length = 0
  expect(await snapshot("b1")).not.toHaveProperty("synced")
  expect(calls.order).toEqual(["memory"])
})

it("a guest that fails, is not there, or never answers is copied all the same, and it is said", async () => {
  vi.useFakeTimers()
  for (const agent of [async () => ({ code: 1 }), () => Promise.reject(new Error("no agent")), () => new Promise<never>(() => {})]) {
    calls.agent = agent
    calls.order.length = 0
    const made = snapshot("b1", { memory: false })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(await made).toMatchObject({ kind: "disks", synced: false })
    expect(calls.order).toEqual([SYNC, "disks"])
  }
})
