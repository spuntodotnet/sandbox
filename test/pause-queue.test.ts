import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { PAUSE_WAIT_MAX_MS, hurry, inTurn, isWaiting, isWriting, leave } from "../src/engine/pause-queue"

/** A pause whose writing ends when the test says so. */
function pause(handle: string, log: string[]) {
  let end!: (err?: Error) => void
  const writing = new Promise<void>((ok, no) => (end = (err) => (err ? no(err) : ok())))
  const done = inTurn(handle, async () => {
    log.push(handle)
    await writing
  })
  return { done, end }
}
const settle = () => vi.advanceTimersByTimeAsync(0)

describe("one pause at a time", () => {
  let warn: ReturnType<typeof vi.spyOn>
  beforeEach(() => {
    vi.useFakeTimers()
    warn = vi.spyOn(console, "warn").mockImplementation(() => {})
  })
  afterEach(() => {
    vi.useRealTimers()
    warn.mockRestore()
  })

  it("in the order they were asked for, the next one even after one that failed", async () => {
    const log: string[] = []
    const [a, b, c] = ["a", "b", "c"].map((h) => pause(h, log)) as [ReturnType<typeof pause>, ReturnType<typeof pause>, ReturnType<typeof pause>]
    // At once: nobody sees a box neither waiting nor writing.
    expect([isWriting("a"), isWaiting("b"), isWaiting("c")]).toEqual([true, true, true])
    await settle()
    expect(log).toEqual(["a"])
    a.end(new Error("disk"))
    await expect(a.done).rejects.toThrow("disk")
    expect(isWriting("b")).toBe(true)
    b.end()
    expect(await b.done).toBe(true)
    c.end()
    await c.done
    expect(log).toEqual(["a", "b", "c"])
    expect(isWriting("c")).toBe(false)
  })

  it("one that leaves never runs, and the others keep their places", async () => {
    const log: string[] = []
    const [a, b, c] = [pause("a", log), pause("b", log), pause("c", log)]
    leave("b")
    expect(isWaiting("b")).toBe(false)
    expect(await b.done).toBe(false)
    // Too late for one that is being written.
    leave("a")
    expect(isWriting("a")).toBe(true)
    a.end()
    await a.done
    c.end()
    await c.done
    expect(log).toEqual(["a", "c"])
  })

  it("waits 10 minutes at most, and says so", async () => {
    const log: string[] = []
    const [a, b] = [pause("a", log), pause("b", log)]
    await vi.advanceTimersByTimeAsync(PAUSE_WAIT_MAX_MS - 1)
    expect(log).toEqual(["a"])
    await vi.advanceTimersByTimeAsync(1)
    expect(log).toEqual(["a", "b"])
    expect(warn.mock.calls.flat().join()).toMatch(/b: its pause waited 10 min, it goes now \(1 being written, 0 more waiting\)/)
    a.end()
    b.end()
    await Promise.all([a.done, b.done])
  })

  it("a start refused for lack of memory lets the next one go, two at once at most", async () => {
    expect(hurry()).toBe("")
    const log: string[] = []
    const all = ["a", "b", "c", "d"].map((h) => pause(h, log))
    await settle()
    expect(hurry()).toMatch(/3 pauses waiting to free theirs, the next one goes now/)
    await settle()
    expect(log).toEqual(["a", "b"])
    expect(hurry()).toMatch(/2 pauses waiting to free theirs, 2 being written already/)
    await settle()
    expect(log).toEqual(["a", "b"])
    // Hurried or not, the next waits until nothing is being written any more.
    all[0]!.end()
    await all[0]!.done
    expect(log).toEqual(["a", "b"])
    all.forEach((p) => p.end())
    await Promise.all(all.map((p) => p.done))
    expect(log).toEqual(["a", "b", "c", "d"])
  })

  it("with their writes bounded, a refusal says how many wait and lets none go", async () => {
    process.env.SPUNTO_FC_PAUSE_WRITE_MB_S = "100"
    try {
      const log: string[] = []
      const all = ["a", "b", "c"].map((h) => pause(h, log))
      await settle()
      expect(hurry()).toBe(" — 2 pauses waiting to free theirs, 1 being written already")
      await settle()
      expect(log).toEqual(["a"])
      all.forEach((p) => p.end())
      await Promise.all(all.map((p) => p.done))
      expect(log).toEqual(["a", "b", "c"])
    } finally {
      delete process.env.SPUNTO_FC_PAUSE_WRITE_MB_S
    }
  })
})
