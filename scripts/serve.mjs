// The docs site as sandbox.spunto.net serves it (docs/nginx.conf), for a worker's :3000: the static export in
// .serve/current/out, `$uri`, `$uri.html`, `$uri/index.html`, then 404.html; /install.sh and /healthz. Read on each
// request, so scripts/start.sh swaps .serve/current without restarting this.
import { createServer } from "node:http"
import { readFile, stat } from "node:fs/promises"
import { extname, join, normalize } from "node:path"

const ROOT = new URL("..", import.meta.url).pathname
const PORT = Number(process.env.PORT ?? 3000)
const TYPES = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json",
  ".txt": "text/plain; charset=utf-8", ".md": "text/markdown; charset=utf-8", ".svg": "image/svg+xml",
  ".png": "image/png", ".jpg": "image/jpeg", ".webp": "image/webp", ".ico": "image/x-icon", ".woff2": "font/woff2",
  ".sh": "text/x-shellscript", ".xml": "application/xml", ".mp4": "video/mp4",
}

// The RUM, as docs/nginx.conf does it: /o2/config from SPUNTO_RUM_* (204 without them, which is the case on a worker:
// nothing is sent), /o2/rum/v1/<org>/<stream> relayed to the gate with the browser's Origin.
const RUM = process.env.SPUNTO_RUM_SITE && process.env.SPUNTO_RUM_CLIENT_TOKEN && process.env.SPUNTO_RUM_APPLICATION_ID
  ? { site: process.env.SPUNTO_RUM_SITE, clientToken: process.env.SPUNTO_RUM_CLIENT_TOKEN, applicationId: process.env.SPUNTO_RUM_APPLICATION_ID }
  : null

async function relayRum(req, res) {
  const chunks = []
  for await (const c of req) chunks.push(c)
  const keep = ["content-type", "content-encoding", "user-agent", "accept-language", "origin", "referer"]
  const headers = Object.fromEntries(keep.filter((k) => req.headers[k]).map((k) => [k, req.headers[k]]))
  try {
    const r = await fetch(`https://${RUM.site}${req.url.slice(3)}`, { method: "POST", headers, body: Buffer.concat(chunks) })
    res.writeHead(r.status, { "content-type": r.headers.get("content-type") ?? "text/plain" }).end(Buffer.from(await r.arrayBuffer()))
  } catch {
    res.writeHead(502).end()
  }
}

async function file(path) {
  try { return (await stat(path)).isFile() ? path : null } catch { return null }
}

createServer(async (req, res) => {
  let url
  try { url = decodeURIComponent(new URL(req.url, "http://x").pathname) }
  catch { res.writeHead(400).end("bad request\n"); return } // a malformed %: an answer, not a crash
  if (url === "/healthz") return res.end("ok\n")
  if (url === "/o2/config") {
    if (!RUM) return res.writeHead(204, { "cache-control": "no-store" }).end()
    return res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" })
      .end(JSON.stringify({ clientToken: RUM.clientToken, applicationId: RUM.applicationId }))
  }
  if (req.method === "POST" && RUM && /^\/o2\/rum\/v1\/[a-z0-9_-]+\/[a-z]+$/.test(url)) return relayRum(req, res)
  const out = join(ROOT, ".serve/current/out")
  const rel = normalize(url).replace(/^(\.\.[/\\])+/, "")
  const found = url === "/install.sh" ? join(ROOT, "install.sh")
    : (await file(join(out, rel))) ?? (await file(join(out, rel + ".html"))) ?? (await file(join(out, rel, "index.html")))
  const path = found ?? (await file(join(out, "404.html")))
  if (!path) { res.writeHead(404).end("not built yet: bash scripts/start.sh\n"); return }
  const type = TYPES[extname(path)] ?? "application/octet-stream"
  const body = await readFile(path)
  // A byte range, as nginx answers one: Safari plays a video only through them.
  const range = found && /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "")
  if (range) {
    const start = range[1] ? Number(range[1]) : Math.max(0, body.length - Number(range[2]))
    const end = range[1] && range[2] ? Math.min(Number(range[2]), body.length - 1) : body.length - 1
    res.writeHead(206, { "content-type": type, "accept-ranges": "bytes", "content-range": `bytes ${start}-${end}/${body.length}` })
    return res.end(body.subarray(start, end + 1))
  }
  res.writeHead(found ? 200 : 404, { "content-type": type, "accept-ranges": "bytes" })
  res.end(body)
}).listen(PORT, "0.0.0.0", () => console.log(`site on :${PORT}`))
