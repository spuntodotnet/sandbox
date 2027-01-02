/**
 * A build sent to a bucket and fetched from it: by which address, and what becomes of a connection that stands still. `zfs` is a script,
 * the bucket a real server that listens on both families.
 */
import { randomBytes } from "node:crypto"
import dns from "node:dns"
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import http, { type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import zlib from "node:zlib"
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest"

const dir = mkdtempSync(`${tmpdir()}/fc-build-`)
process.env.SPUNTO_FC_STATE = dir
process.env.PATH = `${dir}:${process.env.PATH}`
const data = randomBytes(2.5 * 1024 ** 2)
writeFileSync(`${dir}/disk`, data)
writeFileSync(`${dir}/zfs`, `#!/bin/sh\ncase "$1" in\nsend) cat ${dir}/disk ;;\nreceive) cat > ${dir}/received ;;\nget) echo 1000000000000 ;;\nlist) case "$*" in *snapshot*) echo ok ;; *) echo "dataset does not exist" >&2; exit 1 ;; esac ;;\nesac\n`)
chmodSync(`${dir}/zfs`, 0o755)
vi.mock("../src/engine/host", async (original) => ({ ...(await original<typeof import("../src/engine/host")>()), ensureHost: async () => {} }))
const { engine } = await import("../src/engine/engine")
const { fetchBuild } = await import("../src/engine/builds")
const { reg } = await import("../src/engine/registry")

const PART = 1024 ** 2
/** Who asked, by which address, over which connection. */
let seen: { part: number; ip: string; port: number }[] = []
let parts = new Map<number, Buffer>()
/** Takes the request instead of the bucket when it answers true. */
let odd: (req: IncomingMessage, res: ServerResponse, nth: number) => boolean = () => false
const bucket = async (req: IncomingMessage, res: ServerResponse) => {
  const part = Number(req.url!.slice(1).split("?")[0])
  const nth = seen.push({ part, ip: req.socket.remoteAddress!, port: req.socket.remotePort! })
  if (odd(req, res, nth)) return
  if (req.method === "GET") return void res.writeHead(200).end(zlib.zstdCompressSync(data))
  const chunks: Buffer[] = []
  for await (const c of req) chunks.push(c as Buffer)
  parts.set(part, Buffer.concat(chunks))
  res.writeHead(200, { etag: `"${part}"` }).end()
}
const four = http.createServer((q, s) => void bucket(q, s).catch(() => {}))
await new Promise<void>((r) => four.listen(0, "127.0.0.1", r))
const { port } = four.address() as AddressInfo
const six = http.createServer((q, s) => void bucket(q, s).catch(() => {}))
const hasSix = await new Promise<boolean>((r) => six.once("error", () => r(false)).listen(port, "::1", () => r(true)))
if (!hasSix) console.warn("no IPv6 here: not tried")

const named = (...found: [string, 4 | 6][]) =>
  vi.spyOn(dns, "lookup").mockImplementation(((_h: string, o: { all?: boolean }, cb: (e: null, a: unknown, family?: number) => void) =>
    o.all ? cb(null, found.map(([address, family]) => ({ address, family }))) : cb(null, ...found[0]!)) as never)
let lines: string[] = []
beforeEach(() => {
  seen = []
  parts = new Map()
  odd = () => false
  lines = []
  vi.spyOn(console, "log").mockImplementation(() => {})
  vi.spyOn(console, "error").mockImplementation(() => {})
  vi.spyOn(console, "warn").mockImplementation((l) => void lines.push(String(l)))
})
afterEach(() => {
  vi.restoreAllMocks()
  // Kept for the next request, whatever its name then leads to.
  for (const s of [four, six]) s.closeAllConnections()
})
afterAll(() => {
  for (const s of [four, six]) (s.closeAllConnections(), s.close())
  rmSync(dir, { recursive: true, force: true })
})

let n = 0
async function send() {
  const ref = `bld-${++n}`
  reg().builds[ref] = { ref, state: "ready" } as never
  const urls = Array.from({ length: 5 }, (_, i) => `http://localhost:${port}/${i + 1}?X-Amz-Signature=s3cr3t`)
  await engine.exportBuild({ ref, target: { kind: "multipart", uploadId: "u", partSize: PART, parts: urls } })
  await vi.waitFor(async () => expect((await engine.exportStatus({ ref })).state).not.toBe("uploading"), { timeout: 12_000, interval: 20 })
  return engine.exportStatus({ ref })
}
const whole = () => zlib.zstdDecompressSync(Buffer.concat([...parts.keys()].sort((a, b) => a - b).map((k) => parts.get(k)!))).equals(data)
const get = () => fetchBuild({ ref: "bld-x", pre: "", post: "", phase: "" } as never, { format: "firecracker-zfs", target: { url: `http://localhost:${port}/0?X-Amz-Signature=s3cr3t` } })

it.skipIf(!hasSix)("sends and fetches a build by IPv4 when the name has it, whichever comes first", async () => {
  named(["::1", 6], ["127.0.0.1", 4])
  expect(await send()).toMatchObject({ state: "done", parts: [{ partNumber: 1, etag: '"1"' }, { partNumber: 2 }, { partNumber: 3 }] })
  expect(whole()).toBe(true)
  await get()
  expect(readFileSync(`${dir}/received`).equals(data)).toBe(true)
  expect(seen.map((s) => s.ip)).toEqual(Array(4).fill("127.0.0.1"))
})

it.skipIf(!hasSix)("goes by IPv6 when the name has nothing else", async () => {
  named(["::1", 6])
  expect((await send()).state).toBe("done")
  await get()
  expect(seen.map((s) => s.ip)).toEqual(Array(4).fill("::1"))
})

it("sends a part again, by a new connection, when S3 heard nothing and when nobody answers", async () => {
  odd = (req, res, nth) => {
    if (nth === 1) req.resume().on("end", () => res.writeHead(400).end("<Error><Code>RequestTimeout</Code><Message>s3cr3t</Message></Error>"))
    // Reads nothing, says nothing: the connection soon takes no more.
    return nth <= 2
  }
  // The part has to be larger than what the kernel holds.
  const disk = randomBytes(24 * PART)
  writeFileSync(`${dir}/disk`, disk)
  const ref = `bld-${++n}`
  reg().builds[ref] = { ref, state: "ready" } as never
  await engine.exportBuild({ ref, target: { kind: "multipart", uploadId: "u", partSize: 32 * PART, parts: [`http://127.0.0.1:${port}/1?X-Amz-Signature=s3cr3t`] } })
  await vi.waitFor(async () => expect((await engine.exportStatus({ ref })).state).toBe("done"), { timeout: 12_000, interval: 20 })
  writeFileSync(`${dir}/disk`, data)
  expect(zlib.zstdDecompressSync(parts.get(1)!).equals(disk)).toBe(true)
  expect(new Set(seen.map((s) => s.port)).size).toBe(3)
  expect(lines).toEqual([expect.stringMatching(/part 1: the bucket refused the upload: HTTP 400 \(RequestTimeout\); .*sent again in 1 s$/), expect.stringMatching(/part 1: the upload stood still: the connection took nothing for 3 s; .*sent again in 1 s$/)])
  expect(lines.join()).not.toMatch(/s3cr3t/)
}, 15_000)

it.each([["before it answers", false, "the download stood still for 5 minutes"], ["half-way", true, "the download was cut short after 1000000 bytes (ETIMEDOUT)"]])("ends a download that stands still %s", async (_when, begun, why) => {
  const setTimeout = http.ClientRequest.prototype.setTimeout
  const asked: number[] = []
  vi.spyOn(http.ClientRequest.prototype, "setTimeout").mockImplementation(function (this: http.ClientRequest, ms, cb) {
    asked.push(ms)
    return setTimeout.call(this, 200, cb)
  })
  odd = (_req, res) => (begun && (res.writeHead(200), res.write(zlib.zstdCompressSync(data).subarray(0, 1_000_000))), true)
  await expect(get()).rejects.toThrow(why)
  expect(asked).toEqual([300_000])
})
