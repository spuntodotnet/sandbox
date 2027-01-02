import { createHash, type Hash } from "node:crypto"
import http from "node:http"
import https from "node:https"
import { Readable, Transform, Writable, type TransformCallback } from "node:stream"
import { pipeline } from "node:stream/promises"
import zlib from "node:zlib"
import { upload, type Put, type Uploaded } from "./artifact"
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
async function codeOf(body: AsyncIterable<Uint8Array> | null): Promise<string> {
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
  const code = /<Code>([A-Za-z0-9.]{1,64})<\/Code>/.exec(text)?.[1]
  return code ? ` (${code})` : ""
}
const refusal = (what: string, status: number, code: string) =>
  new TransferError(
    `the bucket refused ${what}: HTTP ${status}${code}${status === 401 || status === 403 ? ", the signed address has expired or does not allow it" : status >= 300 && status < 400 ? ", a redirection, which is not followed" : ""}`,
    status < 500 && status !== 408 && status !== 429,
  )
/** A request that got no answer: its code alone, the rest may quote the address. */
function unanswered(what: string, err: unknown, signal: AbortSignal): TransferError {
  if (signal.aborted) return signal.reason instanceof TransferError ? signal.reason : new TransferError("stopped")
  const e = err as { code?: unknown; cause?: { code?: unknown } } | null
  const code = [e?.cause?.code, e?.code].find((c): c is string => typeof c === "string" && /^[A-Z0-9_]{1,64}$/.test(c))
  return new TransferError(`no answer from the bucket for ${what}${code ? ` (${code})` : ""}`, false)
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

/**
 * By `node:http`, which follows no redirection, and writes the chunks as they are: `fetch` copies a body twice, and a part may be
 * of 512 MiB.
 */
function put(at: string, body: Buffer[], headers: Record<string, string> | undefined, signal: AbortSignal): Promise<Response> {
  return new Promise((resolve, reject) => {
    const url = new URL(at)
    const length = body.reduce((n, c) => n + c.length, 0)
    const req = (url.protocol === "https:" ? https : http).request(url, { method: "PUT", headers: { ...headers, "content-length": length }, signal })
    req.setTimeout(SILENCE_MS, () => req.destroy(Object.assign(new Error("silent"), { code: "ETIMEDOUT" })))
    let answered = false
    req.on("error", (err) => answered || reject(err))
    req.on("response", (res) => {
      // A refusal may come before the whole part is sent: the rest is not.
      answered = true
      void (async () => {
        const kept: Buffer[] = []
        let n = 0
        try {
          for await (const c of res) if ((n += (c as Buffer).length) <= MAX_ERROR_BODY) kept.push(c as Buffer)
        } catch {
          // Cut short: the status is enough.
        }
        if (!req.writableFinished) req.destroy()
        const h = new Headers()
        for (const k of ["etag", "range", "location"]) if (typeof res.headers[k] === "string") h.set(k, res.headers[k])
        const status = res.statusCode ?? 0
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
        if (!req.write(c) && !req.destroyed) await new Promise<void>((r) => (wake = r))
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
export async function sendObject(source: Readable, ended: Promise<void>, target: WriteTarget, opts: { mbPerS: number; signal: AbortSignal; onBytes?: (n: number) => void }): Promise<Sent> {
  const { signal } = opts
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
  const send: Put = async (url, body, headers) => {
    let res: Response
    try {
      res = await put(url, body, headers, signal)
    } catch (err) {
      throw unanswered("the upload", err, signal)
    }
    // GCS says « go on » with a 308 that leads nowhere.
    if (res.ok || (target.kind === "resumable" && res.status === 308 && !res.headers.has("location"))) return res
    throw refusal("the upload", res.status, await codeOf(res.body))
  }
  try {
    await pipeline(
      whole,
      new Pacer(opts.mbPerS),
      zlib.createZstdCompress({ params: { [zlib.constants.ZSTD_c_compressionLevel]: 3 } }),
      async (from: AsyncIterable<Buffer>) => {
        try {
          up = await upload(hashed(from), target, opts.onBytes, send)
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

/** A bucket that says nothing for that long has gone. */
const SILENCE_MS = 5 * 60_000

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
      const req = (url.protocol === "https:" ? https : http).get(url, { headers: source.headers, signal }, resolve)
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
