// What the site serves besides pages (it was nginx's, docs/nginx.conf): the installer, the API's spec, the health check, and the RUM's
// two routes — its configuration, and the relay to Spunto Cloud's gate.
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { Hono } from 'hono'

export const server = new Hono()

server.get('/healthz', (c) => c.text('ok\n'))

// A file of the repository's root, as it is (copied next to the app in the image, one level up in the repository).
const rootFile = (name: string, headers: Record<string, string>) =>
  server.get(`/${name}`, async (c) => {
    for (const file of [path.resolve(name), path.resolve('..', name)]) {
      const body = await readFile(file, 'utf8').catch(() => null)
      if (body !== null) return c.body(body, 200, { 'cache-control': 'no-cache', ...headers })
    }
    return c.text(`${name}: not found\n`, 404)
  })

// `curl -fsSL https://sandbox.spunto.net/install.sh | sudo sh`
rootFile('install.sh', { 'content-type': 'text/x-shellscript; charset=utf-8' })
// The API's spec, for a code generator or a viewer (in a browser, from another site: hence the origin)
rootFile('openapi.yaml', { 'content-type': 'application/yaml; charset=utf-8', 'access-control-allow-origin': '*' })

// The RUM (lib/rum.ts), to Spunto Cloud's observability. The console sets SPUNTO_RUM_* in the service; without them
// (locally, on a worker) /o2/config answers 204 and nothing is sent.
const rum = () => {
  const { SPUNTO_RUM_SITE: site, SPUNTO_RUM_CLIENT_TOKEN: clientToken, SPUNTO_RUM_APPLICATION_ID: applicationId } = process.env
  // into an address and a JSON: none of them needs a quote, a backslash or a space
  const safe = (v?: string): v is string => !!v && /^[A-Za-z0-9._/:-]+$/.test(v)
  return safe(site) && safe(clientToken) && safe(applicationId) ? { site, clientToken, applicationId } : null
}

// what the SDK needs (the public `scr_…` token, the application), or 204: no RUM here
server.get('/o2/config', (c) => {
  const r = rum()
  c.header('cache-control', 'no-store')
  return r ? c.json({ clientToken: r.clientToken, applicationId: r.applicationId }) : c.body(null, 204)
})

// /o2/rum/v1/<org>/<stream> → https://<SPUNTO_RUM_SITE>/rum/v1/<org>/<stream>, the gate: the only paths its SDK writes
// to (not an open relay). The browser's Origin goes through as it is: the gate takes the token only from the service's
// addresses (sandbox.spunto.net, its *.cloud.spunto.net host). X-Client-IP too, the visitor's address: Spunto Cloud's proxy
// writes it over whatever the visitor sent. Never X-Forwarded-For, which a visitor can write, nor a cookie; without
// X-Client-IP nothing stands in for it.
server.post('/o2/rum/v1/:org{[a-z0-9_-]+}/:stream{[a-z]+}', async (c) => {
  const r = rum()
  if (!r) return c.notFound()
  const body = await c.req.arrayBuffer()
  if (body.byteLength > 5 << 20) return c.body(null, 413)
  const keep = ['content-type', 'content-encoding', 'user-agent', 'accept-language', 'origin', 'referer', 'x-client-ip']
  const headers = Object.fromEntries(keep.flatMap((k) => (c.req.header(k) ? [[k, c.req.header(k)!]] : [])))
  const url = new URL(c.req.url)
  try {
    const res = await fetch(`https://${r.site}/rum/v1/${c.req.param('org')}/${c.req.param('stream')}${url.search}`, { method: 'POST', headers, body })
    return c.body(await res.arrayBuffer(), res.status as 200, { 'content-type': res.headers.get('content-type') ?? 'text/plain' })
  } catch {
    return c.body(null, 502)
  }
})
