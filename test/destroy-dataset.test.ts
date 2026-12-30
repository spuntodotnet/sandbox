/** Destroying a disk others were cloned from, while those go too. */
import { beforeEach, expect, it, vi } from "vitest"

const host = vi.hoisted(() => ({ commands: [] as string[], answer: (_: string): { out?: string; err?: string } => ({}) }))
vi.mock("node:child_process", async (orig) => ({
  ...(await orig<typeof import("node:child_process")>()),
  execFile: (cmd: string, args: string[], _opts: unknown, cb: (err: Error | null, out: string, errOut: string) => void) => {
    const line = [cmd, ...args].join(" ")
    host.commands.push(line)
    const { out = "", err = "" } = host.answer(line)
    setImmediate(() => cb(err ? new Error("failed") : null, out, err))
    return {}
  },
}))
const { destroyDataset } = await import("../src/engine/zfs")

const did = () => host.commands.filter((c) => /^zfs (promote|destroy)/.test(c))
const absent = { err: "dataset does not exist" }
beforeEach(() => void (host.commands = []))

it("goes on when the copy it hands its snapshots to has just gone", async () => {
  let copy = true
  host.answer = (c) => {
    if (c.startsWith("zfs promote")) return (copy = false), { err: "cannot promote 'p/copy': dataset does not exist" }
    if (c.includes("-o clones")) return { out: copy ? "p/copy\n" : "-\n" }
    return c === "zfs list -H -o name p/copy" && !copy ? absent : {}
  }
  await destroyDataset("p/box")
  expect(did()).toEqual(["zfs promote p/copy", "zfs destroy -r p/box"])
})

it("still fails on a promote refused for a copy that is there, and destroys nothing", async () => {
  host.answer = (c) => (c.startsWith("zfs promote") ? { err: "cannot promote: out of space" } : c.includes("-o clones") ? { out: "p/copy\n" } : {})
  await expect(destroyDataset("p/box")).rejects.toThrow(/out of space/)
  expect(did()).toEqual(["zfs promote p/copy"])
})

it("hands over again when it was given snapshots since, a few times at most", async () => {
  let given = false
  host.answer = (c) => {
    if (c.includes("-o clones")) return { out: given ? "p/box\n" : "-\n" }
    if (c.startsWith("zfs promote")) return (given = false), {}
    if (c.startsWith("zfs destroy") && did().length === 1) return (given = true), { err: "cannot destroy 'p/copy': volume has dependent clones" }
    return {}
  }
  await destroyDataset("p/copy")
  expect(did()).toEqual(["zfs destroy -r p/copy", "zfs promote p/box", "zfs destroy -r p/copy"])

  host.commands = []
  host.answer = (c) => (c.startsWith("zfs destroy") ? { err: "volume has dependent clones" } : {})
  await expect(destroyDataset("p/copy")).rejects.toThrow(/dependent clones/)
  expect(did()).toHaveLength(4)
})
