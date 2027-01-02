/** One upload of many small chunks, to a real HTTP server that is slow to read, or goes away half-way. */
import { createHash, randomBytes } from "node:crypto"
import http, { type ClientRequest, type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { Readable } from "node:stream"
import { setTimeout as sleep } from "node:timers/promises"
import zlib from "node:zlib"
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest"
import { sendObject } from "../src/engine/transfer-io"

let answer: (req: IncomingMessage, res: ServerResponse) => unknown
const server = http.createServer((req, res) => void answer(req, res))
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
// Sent in one request, and not tried again: what it ends with is what the request ended with.
const target = { kind: "resumable" as const, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/o` }

const warnings: Error[] = []
const warned = (w: Error) => void warnings.push(w)
/** The requests made, with how often each had to wait, and the most listeners it had of one event. */
let made: { req: ClientRequest; waits: number; most: number }[] = []
beforeEach(() => {
  warnings.length = 0
  made = []
  process.on("warning", warned)
  const request = http.request
  vi.spyOn(http, "request").mockImplementation(((...args: Parameters<typeof request>) => {
    const req = request(...args)
    const seen = { req, waits: 0, most: 0 }
    made.push(seen)
    const write = req.write.bind(req) as (c: Buffer) => boolean
    req.write = ((c: Buffer) => {
      const more = write(c)
      if (!more) seen.waits++
      seen.most = Math.max(seen.most, ...["drain", "close", "error"].map((e) => req.listenerCount(e)))
      return more
    }) as typeof req.write
    return req
  }) as typeof request)
})
afterEach(() => {
  process.off("warning", warned)
  vi.restoreAllMocks()
})
afterAll(() => {
  server.closeAllConnections()
  server.close()
})

const data = randomBytes(12 * 1024 ** 2)
const send = (signal = new AbortController().signal) => sendObject(Readable.from([data]), Promise.resolve(), target, { mbPerS: 0, signal })

it("waits for a slow bucket hundreds of times without piling up listeners", async () => {
  const got: Buffer[] = []
  answer = async (req, res) => {
    for await (const c of req) {
      got.push(c as Buffer)
      await sleep(1)
    }
    res.writeHead(200).end()
  }
  const sent = await send()
  const object = Buffer.concat(got)
  expect(sent).toEqual({ bytes: object.length, sha256: createHash("sha256").update(object).digest("hex") })
  expect(zlib.zstdDecompressSync(object).equals(data)).toBe(true)
  // A warning is said on a later tick.
  await sleep(10)
  expect(warnings.map(String)).toEqual([])
  expect(made).toHaveLength(1)
  expect(made[0]!.waits).toBeGreaterThan(20)
  expect(made[0]!.most).toBeLessThanOrEqual(5)
}, 20_000)

it("says so when the bucket goes away half-way, and does not wait for it", async () => {
  answer = async (req) => {
    const { socket } = req
    let n = 0
    for await (const c of req) if ((n += (c as Buffer).length) > 1024 ** 2) break
    socket.destroy()
  }
  await expect(send()).rejects.toThrow(/^no answer from the bucket for the upload \((ECONNRESET|EPIPE)\); \d+\.\d of 12\.6 MB given to the kernel in \d+\.\d s$/)
  // The error comes first, then the "close" that ends a wait for "drain".
  const { req } = made[0]!
  await vi.waitFor(() => expect({ destroyed: req.destroyed, closed: req.closed }).toEqual({ destroyed: true, closed: true }))
}, 10_000)

it("stops while it waits for a bucket that reads nothing", async () => {
  const stop = new AbortController()
  answer = () => {}
  const sending = send(stop.signal)
  sending.catch(() => {})
  await vi.waitFor(() => expect(made[0]?.waits).toBeGreaterThan(0), 5000)
  await sleep(50)
  stop.abort()
  await expect(sending).rejects.toThrow("stopped")
}, 10_000)

it("is not stuck when the request dies in the very write it would wait after", async () => {
  answer = (req) => void req.resume()
  const sending = send()
  sending.catch(() => {})
  await vi.waitFor(() => expect(made).toHaveLength(1), { timeout: 5000, interval: 0 })
  const { req } = made[0]!
  const write = req.write.bind(req) as (c: Buffer) => boolean
  let writes = 0
  req.write = ((c: Buffer) => {
    writes++
    write(c)
    req.destroy(Object.assign(new Error("gone"), { code: "ECONNRESET" }))
    return false
  }) as typeof req.write
  await expect(sending).rejects.toThrow("no answer from the bucket for the upload (ECONNRESET)")
  expect(writes).toBe(1)
}, 10_000)
