/**
 * Moving a build between a machine and the org's bucket (RFC 0041 § 4): a stream, zstd-compressed,
 * into a target minted for ONE object — S3 multipart parts or a GCS resumable session — and back
 * from a read URL. The bytes never pass through the platform, and nothing here can list or delete.
 *
 * The upload logic is the agent's (`apps/agent/src/backup.ts`, RFC 0028), for the same two target
 * kinds: the agent is a separate package, and a backup and a build are the only two writers.
 */

import http from "node:http"
import https from "node:https"
import { Readable, Transform, type Writable } from "node:stream"
import { pipeline } from "node:stream/promises"
import zlib from "node:zlib"
import { SILENCE_MS, way } from "./bucket-address"
import { SandboxError, type ReadTarget, type WriteTarget } from "./types"

/** GCS wants chunks in multiples of 256 KiB; 32 MiB like an S3 part. */
const RESUMABLE_CHUNK = 32 * 1024 * 1024

export type Uploaded = { bytes: number; parts?: { partNumber: number; etag: string }[] }

/** Buffers chunks until `size` bytes are there — the unit of a part or a session chunk. */
class Pending {
  private chunks: Buffer[] = []
  length = 0
  push(c: Buffer) {
    this.chunks.push(c)
    this.length += c.length
  }
  /** Back in front of what came since, less its first `skip` bytes. */
  unshift(chunks: Buffer[], skip: number) {
    const left: Buffer[] = []
    for (const c of chunks) {
      if (skip < c.length) left.push(skip ? c.subarray(skip) : c)
      skip = Math.max(0, skip - c.length)
    }
    this.chunks.unshift(...left)
    this.length += sizeOfAll(left)
  }
  /** As they came, never copied: a part may be of 512 MiB. */
  take(n: number): Buffer[] {
    const out: Buffer[] = []
    let used = 0
    while (n > 0 && used < this.chunks.length) {
      const c = this.chunks[used]!
      if (c.length > n) {
        out.push(c.subarray(0, n))
        this.chunks[used] = c.subarray(n)
        n = 0
      } else {
        out.push(c)
        n -= c.length
        used++
      }
    }
    this.chunks.splice(0, used)
    this.length -= sizeOfAll(out)
    return out
  }
}
const sizeOfAll = (chunks: Buffer[]) => chunks.reduce((n, c) => n + c.length, 0)

/** A `PUT` of these bytes: its answer. `attempt`: 1, then more when the same part is sent again. */
export type Put = (url: string, body: Buffer[], headers?: Record<string, string>, attempt?: number) => Promise<Response>
/** When a part is sent again. */
export type Again = {
  signal?: AbortSignal
  /** How long to wait after this attempt, undefined to give up. `tookMs`: the attempt; `sinceMs`: since the part first failed. */
  wait(attempt: number, tookMs: number, sinceMs: number): number | undefined
  /** Each attempt that failed, the last one too. */
  failed?(what: string, err: unknown, waitMs: number | undefined): void
}
const THREE_TIMES: Again = { wait: (attempt) => (attempt < 3 ? attempt * 1000 : undefined) }
// The system picks the address: an export goes by `sender`.
const fetched: Put = (url, body, headers) => fetch(url, { method: "PUT", headers, body: new Uint8Array(Buffer.concat(body)) })

/** `ms`, or less when `signal` says stop. */
const pause = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve()
    const over = () => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", over)
      resolve()
    }
    const timer = setTimeout(over, ms)
    signal?.addEventListener("abort", over, { once: true })
  })

async function retried<T>(what: string, again: Again, fn: (attempt: number) => Promise<T>): Promise<T> {
  let last: unknown
  let firstFailed: number | undefined
  let attempt = 0
  while (!again.signal?.aborted) {
    const t0 = performance.now()
    try {
      return await fn(++attempt)
    } catch (err) {
      last = err
      const now = performance.now()
      firstFailed ??= now
      const wait = (err as { permanent?: boolean }).permanent ? undefined : again.wait(attempt, now - t0, now - firstFailed)
      if (!again.signal?.aborted) again.failed?.(what, err, wait)
      if (wait === undefined) break
      await pause(wait, again.signal)
    }
  }
  const message = `${what}: ${last instanceof Error ? last.message : String(last)}${attempt > 1 ? ` (tried ${attempt} times)` : ""}`
  // Ours stays ours: whoever shows no other error's words (`said`) can tell.
  throw last instanceof SandboxError ? new SandboxError(message, last.code) : new Error(message)
}

export const MAX_ERROR_BODY = 64 * 1024
/** S3's `<Code>` in the first bytes of a refusal. Nothing else of it is ever said: the address may lead to a service whose words are not for whoever reads the error. */
export async function codeOf(body: AsyncIterable<Uint8Array> | null): Promise<string | undefined> {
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
export const passing = (status: number, code?: string) => status >= 500 || status === 408 || status === 429 || code === "RequestTimeout"

async function refused(what: string, status: number, body: AsyncIterable<Uint8Array> | null) {
  const code = await codeOf(body)
  return Object.assign(new Error(`${what} refused: HTTP ${status}${code ? ` (${code})` : ""}`), { permanent: !passing(status, code) })
}

/** Upload a stream into a write target. `onBytes`: the bytes sent so far, as they go. `send`: what makes each request, and may refuse its answer. `again`: when a part is sent again. */
export async function upload(source: AsyncIterable<Buffer>, target: WriteTarget, onBytes: (n: number) => void = () => {}, send: Put = fetched, again: Again = THREE_TIMES): Promise<Uploaded> {
  const buf = new Pending()
  let sent = 0
  if (target.kind === "multipart") {
    const parts: { partNumber: number; etag: string }[] = []
    const put = async (body: Buffer[]) => {
      const partNumber = parts.length + 1
      const url = target.parts[partNumber - 1]
      if (!url) throw Object.assign(new SandboxError(`the stream is larger than one upload allows (${target.parts.length} parts × ${Math.round(target.partSize / 1024 ** 2)} MiB)`), { permanent: true })
      // A part is idempotent (same number, same bytes): a transient failure is retried.
      const etag = await retried(`part ${partNumber}`, again, async (attempt) => {
        const res = await send(url, body, undefined, attempt)
        if (!res.ok) throw await refused(`part ${partNumber}`, res.status, res.body)
        const tag = res.headers.get("etag")
        // It took the part, and would answer the same again.
        if (!tag) throw Object.assign(new SandboxError("no ETag in the part response"), { permanent: true })
        return tag
      })
      parts.push({ partNumber, etag })
      sent += sizeOfAll(body)
      onBytes(sent)
    }
    for await (const chunk of source) {
      buf.push(chunk)
      while (buf.length >= target.partSize) await put(buf.take(target.partSize))
    }
    if (buf.length || !parts.length) await put(buf.take(buf.length))
    return { bytes: sent, parts }
  }
  if (target.kind === "resumable") {
    // `Content-Range: bytes a-b/*` answered 308, the last request carries the total. Google may keep
    // fewer bytes than sent — the 308's `Range` says how many — so the rest goes back in front.
    const put = (body: Buffer[], total: number | null) => {
      const length = sizeOfAll(body)
      return send(target.url, body, { "Content-Range": length === 0 ? `bytes */${total}` : `bytes ${sent}-${sent + length - 1}/${total ?? "*"}` })
    }
    for await (const chunk of source) {
      buf.push(chunk)
      while (buf.length >= RESUMABLE_CHUNK) {
        const body = buf.take(RESUMABLE_CHUNK)
        const res = await put(body, null)
        if (res.status !== 308) throw await refused("upload chunk", res.status, res.body)
        const kept = /bytes=0-(\d+)/.exec(res.headers.get("range") ?? "")
        const accepted = Math.max(0, (kept ? Number(kept[1]) + 1 : 0) - sent)
        sent += accepted
        buf.unshift(body, accepted)
        onBytes(sent)
      }
    }
    const body = buf.take(buf.length)
    const res = await put(body, sent + sizeOfAll(body))
    if (res.status !== 200 && res.status !== 201) throw await refused("upload completion", res.status, res.body)
    sent += sizeOfAll(body)
    onBytes(sent)
    return { bytes: sent }
  }
  throw new Error(`unknown upload target "${(target as { kind?: string }).kind}"`)
}

/** Compress `source` with zstd and upload it — what an export is, whatever produced the bytes. `by`: how (`sender`). */
export async function compressAndUpload(source: Readable, target: WriteTarget, onBytes?: (n: number) => void, by?: { send: Put; again: Again }): Promise<Uploaded> {
  const zstd = zlib.createZstdCompress({ params: { [zlib.constants.ZSTD_c_compressionLevel]: 3 } })
  source.on("error", (err) => zstd.destroy(err))
  return upload(source.pipe(zstd), target, onBytes, by?.send, by?.again)
}

/**
 * Download an object and decompress it into `sink` (a `zfs receive`'s stdin, a `docker load`
 * request). `onBytes`: the compressed bytes read so far.
 */
export async function downloadInto(target: ReadTarget, sink: NodeJS.WritableStream, onBytes: (n: number) => void = () => {}): Promise<number> {
  // node:http, not fetch: undici asserts — and takes the whole process down — when a response it
  // paused (the sink is slower: a `docker load`, a `zfs receive`) sees its socket end. Seen on
  // 2026-10-13 fetching a 588 MB build into `docker load`.
  const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
    const url = new URL(target.url)
    let answer: http.IncomingMessage | undefined
    const req = (url.protocol === "https:" ? https : http).get(url, { headers: target.headers, ...way(url) }, (r) => resolve((answer = r)))
    req.setTimeout(SILENCE_MS, () => (answer ?? req).destroy(Object.assign(new Error(`the download stood still for ${SILENCE_MS / 60_000} minutes`), { code: "ETIMEDOUT" })))
    req.on("error", reject)
  })
  if ((res.statusCode ?? 0) < 200 || (res.statusCode ?? 0) >= 300) {
    const err = await refused("download", res.statusCode ?? 0, res)
    res.destroy()
    throw err
  }
  // Before the pipeline, which closes both ends whichever failed: an error here while `sink` is still open is the bucket's.
  let cut: string | undefined
  res.once("error", (err: NodeJS.ErrnoException) => {
    if (!(sink as Writable).destroyed) cut = err.code ?? "unknown error"
  })
  let read = 0
  const count = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      read += chunk.length
      onBytes(read)
      cb(null, chunk)
    },
  })
  try {
    await pipeline(res, count, zlib.createZstdDecompress(), sink)
  } catch (err) {
    throw cut ? new Error(`the download was cut short after ${read} bytes (${cut})`) : err
  }
  return read
}

/** "1.4 GB", "312 MB" — for a build's log. */
export const humanBytes = (n: number) => (n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GB` : `${Math.max(1, Math.round(n / 1024 ** 2))} MB`)
