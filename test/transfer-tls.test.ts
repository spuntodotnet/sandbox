/**
 * Parts sent over real TLS, to a bucket behind a network that holds them up. S3 says with a 400 that it heard nothing for a while; a
 * connection may also stand still without a word from anyone.
 */
import { execFileSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import dns from "node:dns"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import type { IncomingMessage, ServerResponse } from "node:http"
import https from "node:https"
import net, { type AddressInfo, type Socket } from "node:net"
import { tmpdir } from "node:os"
import { PassThrough, Readable } from "node:stream"
import { setTimeout as sleep } from "node:timers/promises"
import tls from "node:tls"
import zlib from "node:zlib"
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest"
import { PATIENCE, receiveObject, sendObject, waitAfter, type Patience } from "../src/engine/transfer-io"

// Made here: no key in the repository.
const dir = mkdtempSync(`${tmpdir()}/fc-tls-`)
execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost", "-keyout", `${dir}/key`, "-out", `${dir}/cert`], { stdio: "ignore" })
const [key, cert] = [readFileSync(`${dir}/key`, "utf8"), readFileSync(`${dir}/cert`, "utf8")]
rmSync(dir, { recursive: true })
tls.setDefaultCACertificates([cert])

const PART = 1024 ** 2
type Seen = { part: number; /** Which connection of the bucket's. */ on: number; body: Buffer; req: IncomingMessage; res: ServerResponse }
let parts = new Map<number, Buffer>()
let seen: Seen[] = []
const connections: Socket[] = []
/** Takes the request instead of the bucket when it answers true. */
let odd: (s: Seen, nth: number) => unknown = () => false
/** Silent for that long, the bucket says so, as S3 does. */
let silenceMs = Infinity
const timedOut = (res: ServerResponse, headers = {}) => void res.writeHead(400, headers).end("<Error><Code>RequestTimeout</Code><Message>s3cr3t</Message></Error>")
const bucket = https.createServer({ key, cert }, async (req, res) => {
  const on = connections.indexOf(req.socket)
  const s: Seen = { part: Number(new URL(req.url!, "http://x").pathname.slice(1)), on: on < 0 ? connections.push(req.socket) - 1 : on, body: Buffer.alloc(0), req, res }
  const nth = seen.push(s)
  const chunks: Buffer[] = []
  let heard = Date.now()
  const watch = setInterval(() => {
    if (Date.now() - heard < silenceMs) return
    clearInterval(watch)
    timedOut(res, { connection: "close" })
  }, 20)
  try {
    for await (const c of req) (chunks.push(c as Buffer), (heard = Date.now()))
  } catch {
    return
  } finally {
    clearInterval(watch)
  }
  if (res.writableEnded) return
  s.body = Buffer.concat(chunks)
  if (await odd(s, nth)) return
  parts.set(s.part, s.body)
  res.writeHead(200, { etag: `"${s.part}"` }).end()
})
bucket.on("clientError", (_e, socket) => socket.destroy())
await new Promise<void>((r) => bucket.listen(0, "127.0.0.1", r))

/** The network: what it does of each connection's bytes before they reach the bucket. */
let through: (nth: number, bytes: number, ended: AbortSignal) => unknown = () => {}
let opened = 0
const relayed = new Set<Socket>()
const relay = net.createServer({ pauseOnConnect: true }, async (from) => {
  const nth = ++opened
  relayed.add(from)
  const ended = new AbortController()
  const to = net.connect((bucket.address() as AddressInfo).port, "127.0.0.1")
  from.on("error", () => {})
  from.on("close", () => (ended.abort(), to.destroy()))
  to.on("error", () => {})
  to.on("close", () => from.destroy())
  to.pipe(from)
  let n = 0
  try {
    for await (const c of from) {
      await through(nth, (n += (c as Buffer).length), ended.signal)
      if (!to.write(c as Buffer)) await new Promise<void>((r) => (to.once("drain", r), to.once("close", r)))
    }
  } catch {
    // Given up by the one who sends.
  }
})
await new Promise<void>((r) => relay.listen(0, "127.0.0.1", r))
const port = (relay.address() as AddressInfo).port
const forever = (ended: AbortSignal) => sleep(60_000, undefined, { signal: ended })

beforeEach(() => {
  parts = new Map()
  seen = []
  connections.length = 0
  odd = () => false
  silenceMs = Infinity
  through = () => {}
  opened = 0
})
afterEach(() => {
  vi.restoreAllMocks()
  for (const s of relayed) s.destroy()
  relayed.clear()
})
afterAll(() => {
  bucket.closeAllConnections()
  bucket.close()
  relay.close()
})

let lines: string[] = []
async function send(size: number, patience: Partial<Patience> = {}, signal = new AbortController().signal) {
  lines = []
  const data = randomBytes(size)
  const target = { kind: "multipart" as const, uploadId: "u", partSize: PART, parts: Array.from({ length: 40 }, (_, i) => `https://localhost:${port}/${i + 1}?X-Amz-Signature=s3cr3t`) }
  try {
    const sent = await sendObject(Readable.from([data]), Promise.resolve(), target, { mbPerS: 0, signal, onFailed: (l) => lines.push(l), patience })
    const object = Buffer.concat(Array.from({ length: parts.size }, (_, i) => parts.get(i + 1)!))
    expect(object.length).toBe(sent.bytes)
    expect(zlib.zstdDecompressSync(object).equals(data)).toBe(true)
    return sent
  } finally {
    expect(lines.join()).not.toMatch(/s3cr3t|localhost/)
  }
}
const FAR = String.raw`\d+\.\d of 1\.0 MB given to the kernel in \d+\.\d s`

it("sends a part again after a hole the bucket took for a silence, by another connection", async () => {
  silenceMs = 300
  through = (nth, n, ended) => nth === 1 && n > 300_000 && forever(ended)
  await send(2.5 * PART)
  expect(lines).toEqual([expect.stringMatching(new RegExp(String.raw`^part 1: the bucket refused the upload: HTTP 400 \(RequestTimeout\); ${FAR}; 127\.0\.0\.1 \(IPv4\), new connection; sent again in 1 s$`))])
  expect(seen.map((s) => s.part)).toEqual([1, 1, 2, 3])
  expect(seen[1]!.on).not.toBe(seen[0]!.on)
}, 10_000)

it("sends a part again each time its connection stops being acknowledged half-way, new ones too, until one goes through", async () => {
  // More than the buffers between the two hold.
  const big = { kind: "multipart" as const, uploadId: "u", partSize: 32 * PART, parts: [`https://localhost:${port}/1`] }
  through = (nth, n, ended) => nth <= 3 && n > nth * 3_000_000 && forever(ended)
  const said: string[] = []
  const sent = await sendObject(Readable.from([randomBytes(24 * PART)]), Promise.resolve(), big, { mbPerS: 0, signal: new AbortController().signal, onFailed: (l) => said.push(l), patience: { stallMs: 500 } })
  expect(parts.get(1)!.length).toBe(sent.bytes)
  expect(opened).toBe(4)
  expect(said).toEqual(Array(3).fill(expect.stringMatching(/^part 1: the upload stood still: the connection took nothing for 0\.5 s; \d+\.\d of 25\.2 MB given to the kernel in \d+\.\d s; 127\.0\.0\.1 \(IPv4\), new connection; sent again in 1 s$/)))
  const given = said.map((l) => Number(/; (\d+\.\d) of/.exec(l)![1]))
  given.forEach((mb, i) => expect(mb).toBeGreaterThan((i + 1) * 3 - 0.5))
  expect(Math.max(...given)).toBeLessThan(25)
}, 20_000)

it("sends it again when all of it is written and no answer comes", async () => {
  odd = (_s, nth) => nth === 1
  await send(0.5 * PART, { answerMs: 300 })
  expect(lines).toEqual([expect.stringMatching(/^part 1: the upload stood still: all of it written, no answer for 0\.3 s; 0\.5 of 0\.5 MB given to the kernel in 0\.\d s; 127\.0\.0\.1 \(IPv4\), new connection; sent again in 1 s$/)])
}, 10_000)

it("leaves alone one that is slow, and moves", async () => {
  // 5 MB/s: the part takes more than three times what a connection may stand still.
  let t = Date.now()
  let before = 0
  through = async (_nth, n) => {
    t = Math.max(t, Date.now() - 50) + (n - before) / 5000
    before = n
    if (t - Date.now() > 5) await sleep(t - Date.now())
  }
  const t0 = Date.now()
  const big = { kind: "multipart" as const, uploadId: "u", partSize: 32 * PART, parts: [`https://localhost:${port}/1`] }
  const said: string[] = []
  await sendObject(Readable.from([randomBytes(18 * PART)]), Promise.resolve(), big, { mbPerS: 0, signal: new AbortController().signal, onFailed: (l) => said.push(l), patience: { stallMs: 1000, answerMs: 3000 } })
  expect(said).toEqual([])
  expect(Date.now() - t0).toBeGreaterThan(3000)
}, 15_000)

it("keeps a connection from part to part, never one that failed, nor one of a part sent again", async () => {
  // The bucket would keep it open.
  odd = (s, nth) => nth === 2 && (timedOut(s.res), true)
  await send(3.5 * PART)
  expect(lines).toEqual([expect.stringMatching(/^part 2: .*RequestTimeout.*; 127\.0\.0\.1 \(IPv4\), reused connection; sent again in 1 s$/)])
  expect(seen.map((s) => s.part)).toEqual([1, 2, 2, 3, 4])
  const on = seen.map((s) => s.on)
  expect(on[1]).toBe(on[0])
  expect(new Set(on.slice(1)).size).toBe(3)
  expect(on[4]).toBe(on[3])
}, 10_000)

it("gives up at once on what the bucket will refuse again", async () => {
  odd = (s) => (s.res.writeHead(400).end("<Error><Code>InvalidArgument</Code><Message>RequestTimeout s3cr3t</Message></Error>"), true)
  await expect(send(0.5 * PART)).rejects.toThrow(/^part 1: the bucket refused the upload: HTTP 400 \(InvalidArgument\); 0\.5 of 0\.5 MB given to the kernel in 0\.\d s$/)
  expect(seen).toHaveLength(1)
  expect(lines).toEqual([expect.stringMatching(/; given up$/)])
})

it("gives up on a part that fails for too long, and says how often it was tried", async () => {
  odd = (s) => (timedOut(s.res), true)
  await expect(send(0.5 * PART, { giveUpMs: 1500 })).rejects.toThrow(/^part 1: .*\(RequestTimeout\); .* \(tried 2 times\)$/)
  expect(lines.map((l) => l.split("; ").at(-1))).toEqual(["sent again in 1 s", "given up"])
}, 10_000)

it("stops at once while it waits to send a part again", async () => {
  odd = (s) => (timedOut(s.res), true)
  const stop = new AbortController()
  const sending = send(0.5 * PART, {}, stop.signal)
  sending.catch(() => {})
  await vi.waitFor(() => expect(lines).toHaveLength(1))
  const t0 = Date.now()
  stop.abort()
  await expect(sending).rejects.toThrow("stopped")
  expect(Date.now() - t0).toBeLessThan(500)
  await sleep(1200)
  expect(seen).toHaveLength(1)
})

// ── Which address ───────────────────────────────────────────────────────────

/** Names as a resolver would give them. */
const named = (...found: [string, 4 | 6][]) =>
  vi.spyOn(dns, "lookup").mockImplementation(((_h: string, _o: unknown, cb: (e: Error | null, a?: dns.LookupAddress[]) => void) =>
    found.length ? cb(null, found.map(([address, family]) => ({ address, family }))) : cb(Object.assign(new Error("getaddrinfo ENOTFOUND localhost"), { code: "ENOTFOUND" }))) as never)
/** The same bucket by IPv6, and how many came that way; undefined where there is no IPv6. */
async function byIPv6() {
  let came = 0
  const sockets = new Set<Socket>()
  const six = net.createServer((s) => {
    came++
    sockets.add(s)
    const to = net.connect((bucket.address() as AddressInfo).port, "127.0.0.1")
    s.on("error", () => to.destroy()).on("close", () => to.destroy()).pipe(to).on("error", () => s.destroy()).on("close", () => s.destroy()).pipe(s)
  })
  if (!(await new Promise<boolean>((r) => six.once("error", () => r(false)).listen(port, "::1", () => r(true))))) return void console.warn("no IPv6 here: not tried")
  return { came: () => came, close: () => (sockets.forEach((s) => s.destroy()), six.close()) }
}

it("goes by IPv4 when the name has it, however the addresses come, and stays there after a failure", async () => {
  const six = await byIPv6()
  if (!six) return
  named(["::1", 6], ["127.0.0.1", 4])
  through = (nth, n, ended) => nth <= 2 && n > 300_000 && forever(ended)
  try {
    await send(2.5 * PART, { answerMs: 400 })
    expect(lines).toEqual(Array(2).fill(expect.stringMatching(/; 127\.0\.0\.1 \(IPv4\), new connection; sent again in \d s$/)))
    expect(six.came()).toBe(0)
  } finally {
    six.close()
  }
}, 15_000)

it("never turns to IPv6 when IPv4 does not answer", async () => {
  const six = await byIPv6()
  if (!six) return
  // Nobody listens on that one.
  named(["::1", 6], ["127.0.0.9", 4])
  try {
    await expect(send(0.5 * PART, { unreachableMs: 1500 })).rejects.toThrow(/ECONNREFUSED/)
    expect(lines).toHaveLength(2)
    expect(six.came()).toBe(0)
  } finally {
    six.close()
  }
}, 10_000)

it("goes by IPv6 when the name has nothing else", async () => {
  const six = await byIPv6()
  if (!six) return
  named(["::1", 6])
  odd = (s, nth) => nth === 1 && (timedOut(s.res), true)
  try {
    await send(0.5 * PART)
    expect(lines).toEqual([expect.stringMatching(/; ::1 \(IPv6\), new connection; /)])
    expect(six.came()).toBe(2)
  } finally {
    six.close()
  }
}, 10_000)

it("downloads by IPv4 too, and checks the certificate against the name all the same", async () => {
  const six = await byIPv6()
  if (!six) return
  named(["::1", 6], ["127.0.0.1", 4])
  const get = (host: string) => receiveObject({ url: `https://${host}:${port}/1`, bytes: 1, sha256: "" }, new PassThrough(), { mbPerS: 0, signal: new AbortController().signal })
  odd = (s) => (s.res.writeHead(404).end(), true)
  try {
    await expect(get("localhost")).rejects.toThrow("the bucket refused the download: HTTP 404")
    await expect(get("elsewhere.test")).rejects.toThrow("no answer from the bucket for the download (ERR_TLS_CERT_ALTNAME_INVALID)")
    expect(six.came()).toBe(0)
  } finally {
    six.close()
  }
})

it("says that a name has no address, and does not try for 10 minutes", async () => {
  named()
  await expect(send(0.5 * PART, { unreachableMs: 1500 })).rejects.toThrow(/^part 1: the bucket's name has no address \(ENOTFOUND\); 0\.0 of 0\.5 MB given to the kernel in 0\.0 s \(tried 2 times\)$/)
  expect(lines).toEqual([expect.stringMatching(/; not connected; sent again in 1 s$/), expect.stringMatching(/; not connected; given up$/)])
}, 10_000)

it("has more patience after a few attempts: a slow network gets there", async () => {
  // All written at once, and answered after 600 ms.
  odd = async () => void (await sleep(600))
  await send(0.5 * PART, { answerMs: 200, slowAnswerMs: 3000, quickAttempts: 2 })
  expect(lines).toEqual(Array(2).fill(expect.stringMatching(/no answer for 0\.2 s/)))
  expect(seen).toHaveLength(3)
}, 10_000)

it("waits longer and longer for a bucket that fails at once, hardly after one that stood still, 10 minutes in all", () => {
  const wait = waitAfter(PATIENCE)
  expect([1, 2, 3, 4, 5, 6, 30].map((n) => wait(n, 50, 0))).toEqual([1000, 2000, 5000, 10_000, 20_000, 20_000, 20_000])
  expect(wait(7, 20_001, 300_000)).toBe(1000)
  expect(wait(7, 50, 580_001)).toBeUndefined()
  // How many attempts that makes when each stands still.
  const attempts = (quick: number, slow: number) => {
    let n = 1
    for (let since = 0; wait(n, quick, since) !== undefined; since += 1000 + (n > PATIENCE.quickAttempts ? slow : quick)) n++
    return n
  }
  expect(attempts(PATIENCE.stallMs, PATIENCE.slowStallMs)).toBe(33)
  expect(attempts(PATIENCE.answerMs, PATIENCE.slowAnswerMs)).toBe(13)
})
