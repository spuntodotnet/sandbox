import { createHash, type Hash } from "node:crypto"
import dns from "node:dns"
import http from "node:http"
import https from "node:https"
import type { LookupFunction, Socket } from "node:net"
import { Readable, Transform, Writable, type TransformCallback } from "node:stream"
import { pipeline } from "node:stream/promises"
import zlib from "node:zlib"
import { upload, type Again, type Put, type Uploaded } from "./artifact"
import { SandboxError, type ImportSource, type WriteTarget } from "./types"

// ── A disk's bytes, to a bucket and back ────────────────────────────────────
//
// An address here is signed: whoever reads it may use it. None is ever in an error, a log, a trace or the registry, nor a
// header: what Node says of a failed request may quote both, so only its code is kept (`said`), and of a bucket's
// answer only the status and S3's own `<Code>`, never its body.

/** An error whose words are ours: the only kind whose message is shown or kept. `permanent`: no use trying again. */
export class TransferError extends SandboxError {
  constructor(
    message: string,
    readonly permanent = true,
  ) {
    super(message)
  }
}

/** What may be said of any error: its message if it is ours, its code otherwise. */
export function said(err: unknown): string {
  if (err instanceof SandboxError) return err.message
  const code = (err as { code?: unknown } | null)?.code
  const known = typeof code === "string" && /^[A-Za-z0-9_]{1,64}$/.test(code) ? code : "unknown error"
  return known.startsWith("ZSTD_") || known.startsWith("Z_") ? `the object is not what an export wrote, or is damaged (${known})` : `the transfer failed (${known})`
}

/** An address is checked before anything is sent: what is wrong is said, the address is not. */
export function checkUrl(url: unknown, what: string): string {
  const bad = (why: string) => new SandboxError(`${what}: ${why}`, "invalid")
  if (typeof url !== "string" || !url || url.length > 16_384 || !URL.canParse(url)) throw bad("not an address")
  const u = new URL(url)
  if (u.protocol !== "https:" && u.protocol !== "http:") throw bad("only http and https addresses are taken")
  if (u.username || u.password) throw bad("an address with a user or a password is not taken")
  return url
}

export function checkHeaders(headers: unknown, what: string): Record<string, string> | undefined {
  if (headers === undefined) return undefined
  const bad = () => new SandboxError(`${what}: headers are names and values, as strings`, "invalid")
  if (!headers || typeof headers !== "object" || Array.isArray(headers)) throw bad()
  for (const [k, v] of Object.entries(headers)) {
    try {
      if (typeof v !== "string") throw bad()
      http.validateHeaderName(k)
      http.validateHeaderValue(k, v)
    } catch {
      throw bad()
    }
  }
  return headers as Record<string, string>
}

const MAX_ERROR_BODY = 64 * 1024
/** S3's `<Code>` in the first bytes of a refusal; nothing else of it is kept. */
async function codeOf(body: AsyncIterable<Uint8Array> | null): Promise<string | undefined> {
  let text = ""
  try {
    if (body)
      for await (const c of body) {
        text += Buffer.from(c).toString("latin1")
        if (text.length >= MAX_ERROR_BODY) break
      }
  } catch {
    // Cut short: the status is enough.
  }
  return /<Code>([A-Za-z0-9.]{1,64})<\/Code>/.exec(text)?.[1]
}
/**
 * Worth trying again. S3 says with a 400 that the connection went quiet (`RequestTimeout`), the only code of a 4xx that the AWS SDKs
 * all try again as it is: the others want another signature, or another request.
 */
const passing = (status: number, code?: string) => status >= 500 || status === 408 || status === 429 || code === "RequestTimeout"
const refusal = (what: string, status: number, code: string | undefined, more = "") =>
  new TransferError(
    `the bucket refused ${what}: HTTP ${status}${code ? ` (${code})` : ""}${status === 401 || status === 403 ? ", the signed address has expired or does not allow it" : status >= 300 && status < 400 ? ", a redirection, which is not followed" : ""}${more}`,
    !passing(status, code),
  )
/** A request that got no answer: its code alone, the rest may quote the address. */
function unanswered(what: string, err: unknown, signal: AbortSignal, more = ""): TransferError {
  if (signal.aborted) return signal.reason instanceof TransferError ? signal.reason : new TransferError("stopped")
  if (err instanceof TransferError) return new TransferError(`${err.message}${more}`, err.permanent)
  const e = err as { code?: unknown; cause?: { code?: unknown } } | null
  const code = [e?.cause?.code, e?.code].find((c): c is string => typeof c === "string" && /^[A-Z0-9_]{1,64}$/.test(c))
  if (code === "ENOTFOUND") return new TransferError(`the bucket's name has no address (${code})${more}`, false)
  return new TransferError(`no answer from the bucket for ${what}${code ? ` (${code})` : ""}${more}`, false)
}

/** How much lateness it may make up for: a transfer that was held up does not then hit the disks all at once. */
const CATCH_UP_MS = 500
/** Lets `mbPerS` MB (10^6 bytes) through a second, 0 as fast as they come. Of the disk's own bytes, not of the network's: what the pool reads or writes is what the boxes feel. */
export class Pacer extends Transform {
  private next = performance.now()
  private timer?: NodeJS.Timeout
  constructor(private readonly mbPerS: number) {
    super()
  }
  override _transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback) {
    if (!this.mbPerS) return cb(null, chunk)
    const now = performance.now()
    this.next = Math.max(this.next, now - CATCH_UP_MS) + chunk.length / (this.mbPerS * 1000)
    const wait = this.next - now
    // Under that, a timer is not accurate: what is owed adds up.
    if (wait < 5) return cb(null, chunk)
    this.timer = setTimeout(() => cb(null, chunk), wait)
  }
  override _destroy(err: Error | null, cb: (err?: Error | null) => void) {
    clearTimeout(this.timer)
    cb(err)
  }
}

/** A bucket that says nothing for that long has gone. */
const SILENCE_MS = 5 * 60_000

/** How long a part may stand still before it is sent again. */
export type Patience = {
  /** Before the connection takes its first byte: a name to resolve, a connection to open, TLS. */
  openMs: number
  /**
   * The connection takes no byte. Once it is no longer acknowledged, the kernel's buffer fills and nothing more goes in: seen at once.
   * A slow one stands still too, for the time a third of that buffer (4 MiB at most) takes to go: 3 s are for 470 KB/s and up.
   */
  stallMs: number
  /** All is written, no answer yet: up to those 4 MiB are still on their way, unseen, then the bucket has its own work to do. */
  answerMs: number
  /** After that many attempts the network may simply be slow: the two below then take the place of the two above. Enough from 70 KB/s. */
  quickAttempts: number
  slowStallMs: number
  slowAnswerMs: number
  /**
   * A part that fails for that long, from its first failure, ends the export. 33 attempts that stand still half-way, 13 if they all do at
   * the very end: with 3 new connections out of 10 that stall, 1500 parts of which one has to fail 13 times is 1 export in 4000.
   */
  giveUpMs: number
  /** The same for a bucket no connection can be made with (refused, unknown name, no answer, a certificate that is not right): the others wait behind. */
  unreachableMs: number
}
export const PATIENCE: Patience = { openMs: 10_000, stallMs: 3_000, answerMs: 30_000, quickAttempts: 5, slowStallMs: 20_000, slowAnswerMs: 60_000, giveUpMs: 10 * 60_000, unreachableMs: 90_000 }
const WAITS_MS = [1_000, 2_000, 5_000, 10_000, 20_000]
/** Longer and longer, for a bucket that is overloaded or gone. An attempt that stood still has waited already. */
export const waitAfter = (p: Patience) => (attempt: number, tookMs: number, sinceMs: number) => {
  const wait = tookMs >= p.stallMs ? WAITS_MS[0]! : WAITS_MS[Math.min(attempt, WAITS_MS.length) - 1]!
  return sinceMs + wait > p.giveUpMs ? undefined : wait
}

/** One request, as far as it went. */
type Attempt = {
  t0: number
  total: number
  /** To the kernel, which may hold up to 4 MiB of it: not what the bucket received. */
  given: number
  ip?: string
  family?: 4 | 6
  reused?: boolean
  /** A connection was made, and took something. */
  reached?: boolean
}
const mb = (n: number) => (n / 1e6).toFixed(1)
const howFar = (a: Attempt) => `; ${mb(a.given)} of ${mb(a.total)} MB given to the kernel in ${((performance.now() - a.t0) / 1000).toFixed(1)} s`
const where = (a?: Attempt) => (a?.ip ? `${a.ip} (IPv${a.family}), ${a.reused ? "reused" : "new"} connection` : "not connected")

/**
 * The addresses of a bucket: those in IPv4 alone when it has some, those in IPv6 otherwise. Large uploads over IPv6 were seen to stall
 * where IPv4 never did. No « IPv4 first »: Node turns to the next address when one has not answered within 250 ms.
 */
export const inIPv4: LookupFunction = (host, o, cb) =>
  dns.lookup(host, { ...o, all: true }, (err, found) => {
    if (err) return cb(err, [])
    const four = found.filter((a) => a.family === 4)
    const kept = four.length ? four : found
    if (!kept.length) cb(Object.assign(new Error("no address"), { code: "ENOTFOUND" }), [])
    else if (o.all) cb(null, kept)
    else cb(null, kept[0]!.address, kept[0]!.family)
  })
// Not Node's own, whose connections may be anyone's, in IPv6. As it does, they drop one nobody used for 5 s.
const KEPT = { keepAlive: true, timeout: 5_000, lookup: inIPv4 }
const agents = { "http:": new http.Agent(KEPT), "https:": new https.Agent(KEPT) }
/** What a request to this address is made with. `fresh`: a connection of its own, kept for nobody. */
const way = (url: URL, fresh = false) => ({ lookup: inIPv4, agent: fresh ? (false as const) : agents[url.protocol as keyof typeof agents] })

/**
 * By `node:http`, which follows no redirection, and writes the chunks as they are: `fetch` copies a body twice, and a part may be
 * of 512 MiB.
 */
function put(at: string, body: Buffer[], headers: Record<string, string> | undefined, signal: AbortSignal, a: Attempt, o: Pick<Patience, "openMs" | "stallMs" | "answerMs"> & { fresh: boolean }): Promise<Response> {
  return new Promise((resolve, reject) => {
    const url = new URL(at)
    const req = (url.protocol === "https:" ? https : http).request(url, {
      method: "PUT",
      headers: { ...headers, "content-length": a.total },
      signal,
      ...way(url, o.fresh),
    })
    let socket: Socket | undefined
    req.on("socket", (s) => {
      socket = s
      const connected = () => Object.assign(a, { ip: s.remoteAddress, family: s.remoteFamily === "IPv6" ? 6 : 4, reused: req.reusedSocket })
      if (s.connecting) s.once("connect", connected)
      else connected()
    })
    let clock: NodeJS.Timeout | undefined
    const within = (ms: number, why: string) => {
      clearTimeout(clock)
      if (!req.destroyed) clock = setTimeout(() => req.destroy(new TransferError(`${why} for ${ms / 1000} s`, false)), ms)
    }
    const moved = () => (a.given < a.total ? within(o.stallMs, "the upload stood still: the connection took nothing") : within(o.answerMs, "the upload stood still: all of it written, no answer"))
    if (a.total) within(o.openMs, "the upload never began: the connection took nothing")
    else moved()
    req.on("close", () => clearTimeout(clock))
    let answered = false
    req.on("error", (err) => answered || reject(err))
    req.on("response", (res) => {
      // A refusal may come before the whole part is sent: the rest is not.
      answered = a.reached = true
      within(o.answerMs, "the upload stood still: an answer not ended")
      void (async () => {
        const kept: Buffer[] = []
        let n = 0
        try {
          for await (const c of res) if ((n += (c as Buffer).length) <= MAX_ERROR_BODY) kept.push(c as Buffer)
        } catch {
          // Cut short: the status is enough.
        }
        clearTimeout(clock)
        const status = res.statusCode ?? 0
        if (!req.writableFinished) req.destroy()
        // Nor is the connection of a refused one kept for the next part.
        if (status >= 400) socket?.destroy()
        const h = new Headers()
        for (const k of ["etag", "range", "location"]) if (typeof res.headers[k] === "string") h.set(k, res.headers[k])
        resolve(new Response(status === 204 || status === 304 ? null : Buffer.concat(kept), { status, headers: h }))
      })().catch(reject)
    })
    // One listener each for the whole request: a part waits hundreds of times.
    let wake = () => {}
    req.on("drain", () => wake())
    req.on("close", () => wake())
    void (async () => {
      for (const c of body) {
        if (answered || req.destroyed) return
        // Not destroyed here: its "close" is still to come, and ends the wait if "drain" never does.
        const more = req.write(c, (err) => {
          if (err || answered) return
          a.given += c.length
          a.reached = true
          moved()
        })
        if (!more && !req.destroyed) await new Promise<void>((r) => (wake = r))
      }
      req.end()
    })()
  })
}

export type Sent = Uploaded & { sha256: string }

/**
 * `source` compressed into one object. `ended`: resolves once what makes `source` ended well. Waited for before the
 * object is finished: a `zfs send` that fails half-way ends its stream just like one that is done.
 */
export async function sendObject(
  source: Readable,
  ended: Promise<void>,
  target: WriteTarget,
  opts: { mbPerS: number; signal: AbortSignal; onBytes?: (n: number) => void; /** A line for the journal, for each attempt at a part that failed. */ onFailed?: (line: string) => void; patience?: Partial<Patience> },
): Promise<Sent> {
  const { signal } = opts
  const patience = { ...PATIENCE, ...opts.patience }
  // A resumable object is not sent again: what may still come is waited for.
  const limits = (attempt: number) =>
    target.kind !== "multipart" ? { openMs: SILENCE_MS, stallMs: SILENCE_MS, answerMs: SILENCE_MS }
    : attempt > patience.quickAttempts ? { openMs: patience.openMs, stallMs: patience.slowStallMs, answerMs: patience.slowAnswerMs }
    : patience
  const hash = createHash("sha256")
  let up: Uploaded | undefined
  let why: unknown
  // Nobody reads it any more: what writes it ends, and so does the wait for its next bytes below.
  const drop = () => void source.destroy()
  signal.addEventListener("abort", drop, { once: true })
  const whole = async function* () {
    for await (const c of source) yield c as Buffer
    await ended
  }
  const hashed = async function* (from: AsyncIterable<Buffer>) {
    for await (const c of from) {
      hash.update(c)
      yield c
    }
  }
  let last: Attempt | undefined
  /** Since when the bucket cannot be reached at all. */
  let away: number | undefined
  const send: Put = async (url, body, headers, attempt = 1) => {
    if (attempt === 1) away = undefined
    const a: Attempt = (last = { t0: performance.now(), total: body.reduce((n, c) => n + c.length, 0), given: 0 })
    let res: Response
    try {
      res = await put(url, body, headers, signal, a, { ...limits(attempt), fresh: attempt > 1 })
    } catch (err) {
      throw unanswered("the upload", err, signal, howFar(a))
    }
    // GCS says « go on » with a 308 that leads nowhere.
    if (res.ok || (target.kind === "resumable" && res.status === 308 && !res.headers.has("location"))) return res
    throw refusal("the upload", res.status, await codeOf(res.body), howFar(a))
  }
  const again: Again = {
    signal,
    wait: (attempt, tookMs, sinceMs) => {
      const wait = waitAfter(patience)(attempt, tookMs, sinceMs)
      if (last?.reached) return ((away = undefined), wait)
      const now = performance.now()
      away ??= now
      return wait !== undefined && now - away + wait <= patience.unreachableMs ? wait : undefined
    },
    failed: (part, err, wait) => opts.onFailed?.(`${part}: ${said(err)}; ${where(last)}; ${wait === undefined ? "given up" : `sent again in ${wait / 1000} s`}`),
  }
  try {
    await pipeline(
      whole,
      new Pacer(opts.mbPerS),
      zlib.createZstdCompress({ params: { [zlib.constants.ZSTD_c_compressionLevel]: 3 } }),
      async (from: AsyncIterable<Buffer>) => {
        try {
          up = await upload(hashed(from), target, opts.onBytes, send, again)
        } catch (err) {
          why = err
          drop()
          throw err
        }
      },
      { signal },
    )
  } catch (err) {
    throw signal.aborted ? unanswered("the upload", err, signal) : (why ?? err)
  } finally {
    signal.removeEventListener("abort", drop)
  }
  return { ...up!, sha256: hash.digest("hex") }
}

// A stream starts with one record of this size, which says what it holds (`dmu_replay_record`, OpenZFS's zfs_ioctl.h).
const BEGIN_BYTES = 312
const MAGIC = 0x2f5bacbacn
const SUBSTREAM = 1
const ZVOL = 3
const FLAG_CLONE = 1
/** Half of a stream taken up again, one with blocks left out, one of encrypted blocks as they are. */
const PARTIAL = (1n << 20n) | (1n << 21n) | (1n << 24n)

/** Why a stream is not the full one of one disk, as `zfs send <disk>@ready` writes it; undefined when it is. */
export function notOneDisk(head: Buffer): string | undefined {
  if (head.length < BEGIN_BYTES || head.readUInt32LE(0) !== 0 || head.readBigUInt64LE(8) !== MAGIC) return "not a ZFS stream"
  const version = head.readBigUInt64LE(16)
  // `zfs send -R` and `-p`: several snapshots or datasets, and properties to set.
  if (Number(version & 3n) !== SUBSTREAM || head.readUInt32LE(4) !== 0) return "a stream of several datasets, or one that carries properties"
  if (head.readUInt32LE(32) !== ZVOL) return "not a disk's stream (a file system?)"
  // Zfs takes one whose origin happens to be on this machine, and makes a clone of another's disk.
  if (head.readBigUInt64LE(48) !== 0n || head.readUInt32LE(36) & FLAG_CLONE) return "an incremental stream"
  if ((version >> 2n) & PARTIAL) return "a partial or encrypted stream"
  return undefined
}

/** Holds back the first record until it is whole and right: `zfs receive` is given nothing of another stream. */
export class OneDisk extends Transform {
  private head: Buffer[] = []
  private length = 0
  private passed = false
  override _transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback) {
    if (this.passed) return cb(null, chunk)
    this.head.push(chunk)
    this.length += chunk.length
    if (this.length < BEGIN_BYTES) return cb()
    const all = Buffer.concat(this.head)
    this.head = []
    const why = notOneDisk(all)
    if (why) return cb(new TransferError(`the object does not hold one disk: ${why}`))
    this.passed = true
    cb(null, all)
  }
  override _flush(cb: TransformCallback) {
    cb(this.passed ? null : new TransferError("the object does not hold one disk: not a ZFS stream"))
  }
}

/** Counts and hashes what was downloaded; its end is an error unless all of it came, and it is what was sent. */
class Checked extends Transform {
  private seen = 0
  private readonly hash: Hash = createHash("sha256")
  constructor(
    private readonly want: { bytes: number; sha256: string },
    private readonly onBytes: (n: number) => void,
  ) {
    super()
  }
  override _transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback) {
    this.seen += chunk.length
    if (this.seen > this.want.bytes) return cb(new TransferError(`the object is larger than the ${this.want.bytes} bytes announced`))
    this.hash.update(chunk)
    this.onBytes(this.seen)
    cb(null, chunk)
  }
  override _flush(cb: TransformCallback) {
    if (this.seen !== this.want.bytes) return cb(new TransferError(`the object is cut short: ${this.seen} bytes of ${this.want.bytes}`))
    if (this.hash.digest("hex") !== this.want.sha256) return cb(new TransferError("the object is not the one that was sent: its sha256 differs"))
    cb()
  }
}

/**
 * One object into `sink` (a `zfs receive`'s input), decompressed, its size and sha256 checked at its end. By `node:http`, which
 * follows no redirection (and see `downloadInto` for why not `fetch`).
 */
export async function receiveObject(source: ImportSource, sink: Writable, opts: { mbPerS: number; signal: AbortSignal; onBytes?: (n: number) => void }): Promise<void> {
  const { signal } = opts
  let res: http.IncomingMessage
  try {
    res = await new Promise<http.IncomingMessage>((resolve, reject) => {
      const url = new URL(source.url)
      const req = (url.protocol === "https:" ? https : http).get(url, { headers: source.headers, signal, ...way(url) }, resolve)
      req.setTimeout(SILENCE_MS, () => req.destroy(Object.assign(new Error("silent"), { code: "ETIMEDOUT" })))
      req.on("error", reject)
    })
  } catch (err) {
    throw unanswered("the download", err, signal)
  }
  const status = res.statusCode ?? 0
  if (status !== 200) {
    const code = await codeOf(res)
    res.destroy()
    throw refusal("the download", status, code)
  }
  const length = res.headers["content-length"]
  if (length !== undefined && Number(length) !== source.bytes) {
    res.destroy()
    throw new TransferError(`the object is ${Number(length)} bytes, not the ${source.bytes} announced`)
  }
  let cut: unknown
  res.once("error", (err) => (cut = err))
  try {
    await pipeline(res, new Checked(source, opts.onBytes ?? (() => {})), zlib.createZstdDecompress(), new OneDisk(), new Pacer(opts.mbPerS), sink, { signal })
  } catch (err) {
    if (signal.aborted || (cut && !(err instanceof SandboxError) && err === cut)) throw unanswered("the rest of the download", err, signal)
    throw err
  }
}
