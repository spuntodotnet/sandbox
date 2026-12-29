import { createHash } from "node:crypto"
import { existsSync, readFileSync, readlinkSync, rmSync } from "node:fs"
import { afterAll, afterEach, expect, it, vi } from "vitest"

const root = vi.hoisted(() => {
  const { mkdtempSync } = require("node:fs") as typeof import("node:fs")
  const { tmpdir } = require("node:os") as typeof import("node:os")
  const root = mkdtempSync(`${tmpdir()}/kernel-`)
  process.env.SPUNTO_FC_OPT = `${root}/opt`
  process.env.SPUNTO_FC_KERNEL_VERSION = "6.18.55-s2"
  delete process.env.SPUNTO_FC_KERNEL
  return root
})
import { GUEST_KERNEL, kernelId } from "../src/engine"
import { ensureKernel } from "../src/engine/host"

afterEach(() => void vi.restoreAllMocks())
afterAll(() => { vi.unstubAllGlobals(); rmSync(root, { recursive: true, force: true }) })

it("held on the previous kernel by SPUNTO_FC_KERNEL_VERSION: that one is fetched, and every start says so", async () => {
  expect(GUEST_KERNEL.version).toBe("6.18.55-s2")
  const body = Buffer.from("the previous kernel")
  GUEST_KERNEL.sha256 = createHash("sha256").update(body).digest("hex") // its own is that of 40 MB
  const fetched = vi.fn(async (url: string) => (url.includes("/token") ? Response.json({ token: "t" }) : new Response(new Uint8Array(body))))
  vi.stubGlobal("fetch", fetched)
  const lines: string[] = []
  vi.spyOn(console, "log").mockImplementation((l) => void lines.push(String(l)))
  await ensureKernel()
  expect(fetched.mock.calls.at(-1)![0]).toContain(GUEST_KERNEL.sha256)
  expect(readFileSync(`${root}/opt/kernels/6.18.55-s2/vmlinux`)).toEqual(body)
  expect(readlinkSync(`${root}/opt/kernels/default`)).toBe("6.18.55-s2/vmlinux")
  expect(existsSync(`${root}/opt/kernels/6.18.71-s1`)).toBe(false)
  const calls = fetched.mock.calls.length
  await ensureKernel()
  expect(fetched.mock.calls).toHaveLength(calls)
  expect(lines.filter((l) => l === `[firecracker] boxes boot on guest kernel 6.18.55-s2 (${kernelId})`)).toHaveLength(2)
})
