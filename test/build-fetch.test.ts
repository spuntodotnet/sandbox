/**
 * A build fetched from a bucket: what is said when it fails. `zfs` is a script, but a real process with real pipes: who fails first, and
 * what the other end sees of it, is what this is about.
 */
import { randomBytes } from "node:crypto"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import zlib from "node:zlib"
import { afterAll, beforeEach, expect, it, vi } from "vitest"

const dir = mkdtempSync(`${tmpdir()}/fc-fetch-`)
process.env.SPUNTO_FC_STATE = dir
process.env.PATH = `${dir}:${process.env.PATH}`
/** What `zfs receive` does, in sh. */
let receive = ""
function zfs(does: string) {
  receive = does
  writeFileSync(`${dir}/zfs`, `#!/bin/sh\ncase "$1" in\nreceive) ${receive} ;;\nget) echo 1000000000000 ;;\nlist) case "$*" in *snapshot*) echo ok ;; *) echo "dataset does not exist" >&2; exit 1 ;; esac ;;\nesac\n`)
  chmodSync(`${dir}/zfs`, 0o755)
}
const { fetchBuild } = await import("../src/engine/builds")

let answer: (res: ServerResponse) => unknown
const server = createServer((_req, res) => void answer(res))
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/o?X-Amz-Signature=s3cr3t`
afterAll(() => {
  server.closeAllConnections()
  server.close()
  rmSync(dir, { recursive: true, force: true })
})

// More than the pipes hold.
const object = zlib.zstdCompressSync(randomBytes(4 * 1024 ** 2))
beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {})
  answer = (res) => res.writeHead(200, { "content-length": object.length }).end(object)
})
const failure = () => fetchBuild({ ref: "bld-x", pre: "", post: "", phase: "" } as never, { format: "firecracker-zfs", target: { url } }).then(() => "done", (e: Error) => e.message)

it("takes what zfs takes", async () => {
  zfs("cat > /dev/null")
  expect(await failure()).toBe("done")
})

it.each([
  ["before it reads", "echo 'cannot receive: no space left' >&2; exit 1"],
  ["after a first MB", "head -c 1000000 > /dev/null; echo 'cannot receive: no space left' >&2; exit 1"],
  ["some time after it closed its input", "exec 0<&-; sleep 0.3; echo 'cannot receive: no space left' >&2; exit 1"],
])("says what zfs said when it stops %s", async (_when, does) => {
  zfs(does)
  // Which end is seen to fail, and how, changes from one time to the next.
  for (let i = 0; i < 8; i++) expect(await failure()).toBe("zfs receive exited with 1: cannot receive: no space left")
}, 20_000)

it("says so too when zfs was gone before the bucket answered", async () => {
  zfs("echo 'cannot receive: no space left' >&2; exit 1")
  answer = (res) => void setTimeout(() => res.writeHead(200).end(object), 200)
  expect(await failure()).toBe("zfs receive exited with 1: cannot receive: no space left")
})

it("says the bucket cut the download, not that zfs then lacked the rest", async () => {
  zfs("cat > /dev/null; echo 'incomplete stream' >&2; exit 1")
  answer = (res) => (res.writeHead(200, { "content-length": object.length }), res.write(object.subarray(0, 1_000_000), () => setTimeout(() => res.destroy(), 50)))
  for (let i = 0; i < 5; i++) expect(await failure()).toMatch(/^the download was cut short after \d+ bytes \(ECONNRESET\)$/)
}, 20_000)

it("says the object is not what it should be, not what zfs made of it", async () => {
  zfs("cat > /dev/null; echo 'incomplete stream' >&2; exit 1")
  answer = (res) => res.writeHead(200).end("the words of some service")
  expect(await failure()).toMatch(/Unknown frame descriptor/)
})

it("says a refusal by its status and S3's code alone", async () => {
  zfs("cat > /dev/null")
  answer = (res) => res.writeHead(403).end("<Error><Code>AccessDenied</Code><Message>s3cr3t</Message></Error>")
  expect(await failure()).toBe("download refused: HTTP 403 (AccessDenied)")
  answer = (res) => res.writeHead(500).end(`the metadata of 169.254.169.254: s3cr3t ${"x".repeat(200_000)}`)
  expect(await failure()).toBe("download refused: HTTP 500")
})
