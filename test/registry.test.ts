import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { beforeEach, expect, it, vi } from "vitest"

const dir = vi.hoisted(() => (process.env.SPUNTO_FC_STATE = `${process.env.TMPDIR ?? "/tmp"}/sbx-registry-${process.pid}`))
const { reg, registryFile, resetRegistry, save } = await import("../src/engine/registry")
const { engine } = await import("../src/engine")

beforeEach(() => {
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  resetRegistry()
})

it("no file is a new machine", async () => {
  expect(reg()).toEqual({ vms: {}, templates: {}, images: {}, builds: {} })
  expect(await engine.describe({ handle: "sbx-a" })).toEqual({ state: "missing" })
})

it.each([
  ["cut short", '{"vms":{"sbx-a":{"env":{"TOKEN":"s3cret"'],
  ["empty", ""],
  ["not JSON", "s3cret"],
  ["something else", "null"],
  ["without its boxes", "{}"],
])("a file %s is an error, said without its content, and stays as it is", async (_, text) => {
  writeFileSync(registryFile(), text)
  for (let i = 0; i < 2; i++) expect(reg).toThrow(/cannot be read \(not a registry\)/)
  expect(save).toThrow(/cannot be read/)
  await expect(engine.describe({ handle: "sbx-a" })).rejects.toThrow(/^(?!.*s3cret).*cannot be read/)
  await expect(engine.destroy({ handle: "sbx-a" })).rejects.toThrow()
  expect(readFileSync(registryFile(), "utf8")).toBe(text)
  // Repaired: read again, without a restart.
  writeFileSync(registryFile(), '{"vms":{}}')
  expect(reg()).toEqual({ vms: {}, templates: {}, images: {}, builds: {} })
})

it("a directory in its place, is an error too", () => {
  mkdirSync(registryFile())
  expect(reg).toThrow(/cannot be read \(EISDIR\)/)
})

it("keeps the registry of the save before beside it, readable by root alone", () => {
  save()
  reg().vms["sbx-a"] = { handle: "sbx-a" } as any
  save()
  reg().vms["sbx-b"] = { handle: "sbx-b" } as any
  save()
  const at = (f: string) => Object.keys(JSON.parse(readFileSync(f, "utf8")).vms)
  expect(at(registryFile())).toEqual(["sbx-a", "sbx-b"])
  expect(at(`${registryFile()}.prev`)).toEqual(["sbx-a"])
  expect(statSync(`${registryFile()}.prev`).mode & 0o777).toBe(0o600)
})

it("a registry that has gone, its .prev still there, is no new machine", () => {
  save()
  save()
  rmSync(registryFile())
  resetRegistry()
  expect(reg).toThrow(/cannot be read \(ENOENT\).*registry\.json\.prev/)
  expect(save).toThrow(/cannot be read/)
  expect(existsSync(registryFile())).toBe(false)
})
