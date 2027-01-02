/** What a call that waits answers when the box dies, or is stopped, before its agent answers. The engine's answers are scripted; its words are checked against the real one. */
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const box = vi.hoisted(() => ({
  /** What `describe` says from a moment on, in ms since the call. */
  says: [] as [number, Record<string, unknown>][],
  /** When the agent answers; never by default. */
  agentAt: Infinity,
  /** A guest that is not there: each connection refused, or neither opened nor refused. */
  hangs: false,
  t0: 0,
  describes: 0,
  dials: 0,
  /** Connections to the agent not closed. */
  open: 0,
}))
vi.mock("../src/engine", async (original) => {
  const m = await original<typeof import("../src/engine")>()
  const describe = async () => (box.describes++, box.says.findLast(([at]) => Date.now() - box.t0 >= at)![1])
  return { ...m, envInService: () => undefined, netnsOf: () => "ns", engine: { ...m.engine, describe, restart: async () => ({ restarting: true }), update: async () => ({ restarting: true }), create: async () => ({}), fork: async () => ({ ref: "f", pauseMs: 1 }) } }
})
vi.mock("node:child_process", async (original) => {
  const { EventEmitter } = await import("node:events")
  const { PassThrough } = await import("node:stream")
  const { frame, T } = await import("../src/protocol")
  const spawn = () => {
    box.dials++
    box.open++
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: () => void box.open-- })
    const up = Date.now() - box.t0 >= box.agentAt
    const timer = up || !box.hangs ? setTimeout(() => (up ? child.stdout.write(frame(T.exit, { code: 0 })) : child.emit("close", 1)), 5) : undefined
    return child
  }
  return { ...(await original<typeof import("node:child_process")>()), spawn }
})
process.env.SBX_STATE_DIR = mkdtempSync(join(tmpdir(), "sbx-dead-"))
// Shorter than the 15 min it is, longer than the 2 of the others: every second of it is played.
process.env.SBX_CREATE_TIMEOUT_MS = "180000"
const { db } = await import("../src/daemon/store")
const { create, fork, restart, update, waitRunning } = await import("../src/daemon/service")

const UP = { state: "running", detail: "firecracker · small" }
const RESTARTING = { state: "stopped", transition: "restarting", detail: "restarting…" }
const STOPPING = { state: "stopped", transition: "stopping", detail: "shutting down…" }
const STOPPED = { state: "stopped", ram: "none", detail: "powered off — a start boots it" }
const PAUSED = { state: "stopped", ram: "saved", detail: "memory saved — a start resumes it" }
/** A clean exit, or a kill whose record is not written yet. */
const ENDED = { state: "stopped", ram: "none", detail: "powered off: its microVM ended without being asked to (journalctl -u spunto-fc-sbx-b1) — a start boots it" }
const KILLED = { state: "error", exit: "signal", detail: "the microVM ended on its own (signal, killed KILL) — journalctl -u spunto-fc-sbx-b1" }

/** What the call answers, and after how long. */
async function answer(call: () => Promise<unknown>, says: typeof box.says, agentAt = Infinity, hangs = false) {
  Object.assign(box, { says, agentAt, hangs, t0: Date.now(), describes: 0, dials: 0, open: 0 })
  let out: { ok?: any; error?: any; ms: number } | undefined
  const since = (o: object) => (out = { ...o, ms: Date.now() - box.t0 })
  call().then((ok) => since({ ok }), (error) => since({ error }))
  while (!out) await vi.advanceTimersByTimeAsync(50)
  // Nothing is left behind: no connection, no look at the box.
  const looked = box.describes
  await vi.advanceTimersByTimeAsync(5_000)
  expect(box.describes).toBe(looked)
  expect(box.open).toBe(0)
  return out as { ok?: any; error?: any; ms: number }
}
const rec = () => db().sandboxes.b1!

beforeEach(() => {
  vi.useFakeTimers()
  db().sandboxes = { b1: { id: "b1", name: "b1", image: "i", size: "small", env: {}, createdAt: "t" } }
})
afterEach(() => void vi.useRealTimers())

const restarts: [string, () => Promise<unknown>][] = [["restart", () => restart("b1", {}, true)], ["update", () => update("b1", { env: { A: "1" } }, true)]]
describe.each(restarts)("%s", (_name, call) => {
  it.each([["ended", ENDED], ["killed", KILLED]])("dead as soon as it is back (%s): an error that says so, at once", async (_how, dead) => {
    const r = await answer(call, [[0, RESTARTING], [1000, dead]])
    expect(r.error).toMatchObject({ code: "upstream", message: `b1: ${dead.detail}` })
    expect(r.ms).toBeLessThan(1500)
  })

  it.each([["ended", ENDED], ["killed", KILLED]])("dead before its agent answers (%s): the same, within a second or so", async (_how, dead) => {
    for (const hangs of [false, true]) {
      const r = await answer(call, [[0, RESTARTING], [1000, UP], [3000, dead]], Infinity, hangs)
      expect(r.error).toMatchObject({ code: "upstream", message: `b1: ${dead.detail}` })
      expect(r.ms).toBeLessThan(4500)
    }
  })

  it("stopped by someone meanwhile, before or after its boot: stopped is what it answers", async () => {
    expect((await answer(call, [[0, RESTARTING], [500, STOPPING], [1500, STOPPED]])).ok).toMatchObject(STOPPED)
    const r = await answer(call, [[0, RESTARTING], [1000, UP], [1500, STOPPING], [4000, STOPPED]])
    expect(r.ok).toMatchObject(STOPPED)
    expect(r.ok).not.toHaveProperty("transition")
    expect(r.ms).toBeLessThan(5500)
  })

  it("its agent alone missing: the whole wait, a look a second", async () => {
    const r = await answer(call, [[0, RESTARTING], [1000, UP]])
    expect(r.error).toMatchObject({ code: "upstream", message: expect.stringContaining("agent did not answer within 120 s") })
    expect(r.ms).toBeGreaterThan(120_000)
    expect(box.describes).toBeLessThan(140)
  })

  it("back: running", async () => {
    const r = await answer(call, [[0, RESTARTING], [1000, UP]], 2000)
    expect(r.ok).toMatchObject(UP)
    expect(r.ms).toBeLessThan(2200)
  })
})

const waits: [string, () => Promise<unknown>][] = [["start", () => waitRunning(rec(), 120_000)], ["create", () => create({ image: "i", name: "n" })], ["fork", () => fork("b1", { name: "n" })]]
describe.each(waits)("%s", (name, call) => {
  const timeout = name === "start" ? 120_000 : 180_000

  it("dead before its agent answers: an error that says why, within a second or so", async () => {
    for (const dead of [ENDED, KILLED]) {
      const r = await answer(call, [[0, UP], [2000, dead]])
      expect(r.error).toMatchObject({ code: "upstream", message: expect.stringContaining(dead.detail) })
      expect(r.ms).toBeLessThan(3500)
      db().sandboxes = { b1: rec() }
    }
  })

  it("dead as its agent answered: not said to be a success", async () => {
    expect((await answer(call, [[0, UP], [500, ENDED]], 500)).error).toMatchObject({ code: "upstream" })
  })

  it("held paused by the engine: waited for, or said at once when it was already", async () => {
    const held = { ...UP, frozen: "pool_full" }
    expect((await answer(call, [[0, UP], [500, held], [8000, UP]], 8100)).ok).toMatchObject(UP)
    db().sandboxes = { b1: rec() }
    const r = await answer(call, [[0, held]])
    expect(r.ok).toMatchObject(held)
    expect(r.ms).toBeLessThan(200)
  })

  it("paused or stopped by someone, or destroyed, meanwhile: as before, waited for until the end", async () => {
    for (const down of [PAUSED, STOPPED, { state: "missing" }]) {
      const r = await answer(call, [[0, UP], [500, { ...STOPPING }], [2000, down]])
      expect(r.error.message).toContain("agent did not answer")
      expect(r.ms).toBeGreaterThanOrEqual(timeout)
      db().sandboxes = { b1: rec() }
    }
    // Started again in time: it runs.
    expect((await answer(call, [[0, UP], [500, PAUSED], [8000, UP]], 8100)).ok).toMatchObject(UP)
  })
})
