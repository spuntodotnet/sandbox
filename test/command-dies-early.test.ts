/** A host command gone before its time is that command's failure, never the daemon's end. */
import { spawn } from "node:child_process"
import { once } from "node:events"
import { afterEach, beforeEach, expect, it } from "vitest"
import { exited } from "../src/engine/builds"
import { run } from "../src/engine/host-commands"

// What would end the daemon, heard here in vitest's place: an error it hears itself fails the run, not the test.
const EVENTS = ["uncaughtException", "unhandledRejection"] as const
const fatal: string[] = []
const heard = (err: unknown) => void fatal.push(err instanceof Error ? err.message : String(err))
let theirs: ((...args: any[]) => void)[][] = []
beforeEach(() => {
  fatal.length = 0
  theirs = EVENTS.map((e) => process.listeners(e as "exit") as ((...args: any[]) => void)[])
  for (const e of EVENTS) process.removeAllListeners(e).on(e, heard)
})
afterEach(() => {
  EVENTS.forEach((e, i) => {
    process.removeListener(e, heard)
    for (const l of theirs[i]!) process.on(e, l)
  })
})
const settled = () => new Promise((r) => setTimeout(r, 50))

// More than a pipe holds: the write is still going on when the command ends, every time.
const input = "x".repeat(1024 * 1024)

it("keeps the exit code of a command that never read its input", async () => {
  await expect(run("true", [], { input })).resolves.toBe("")
  await expect(run("sh", ["-c", "echo refused >&2; exit 3"], { input })).rejects.toThrow(/refused/)
  await settled()
  expect(fatal).toEqual([])
})

it("keeps the failure of a transfer's command until it is asked for", async () => {
  const child = spawn("sh", ["-c", "echo no room >&2; exit 1"], { stdio: ["pipe", "ignore", "pipe"] })
  const done = exited(child, "zfs receive")
  await once(child, "close")
  await settled()
  expect(fatal).toEqual([])
  await expect(done).rejects.toThrow("zfs receive exited with 1: no room")
})
