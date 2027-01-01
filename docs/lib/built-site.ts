// The built site, served as production does (`boiler start` on dist/), and read page by page: what the SEO and Open Graph
// tests look at. `npm test` builds first (`vite build`); the docs are the committed snapshot, so no test depends on the
// CMS. Served behind another host, with a SITE_URL that lies: no address may come from either.
import { type ChildProcess, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'

const root = new URL('..', import.meta.url).pathname
const port = 25000 + Math.floor(Math.random() * 1000)
const local = `http://127.0.0.1:${port}`
const LIAR = 'ailleurs.example'

export const built = existsSync(`${root}dist/rsc`)
export const dist = new URL('../dist/client/', import.meta.url)
let proc: ChildProcess | undefined

async function read(path: string) {
  const res = await fetch(local + path, { headers: { accept: 'application/json, text/html', 'x-forwarded-host': LIAR, 'x-forwarded-proto': 'https' }, redirect: 'manual' })
  return { status: res.status, body: await res.text() }
}

/** Every page by its file name in an export (`index.html`, `fr.html`, `docs/cli.html`, `404.html`), plus `sitemap.xml` and `robots.txt`. */
export const site = new Map<string, string>()

/** What is served besides pages (the API reference's JSON, search and markdown), by address: read while the site runs. */
const others = new Map<string, string>()
export const get = (path: string) => others.get(path) ?? ''

if (built) {
  proc = spawn(process.execPath, [`${root}node_modules/@spunto/boiler/dist/bin/boiler.js`, 'start', `${root}dist`], {
    cwd: root,
    stdio: ['ignore', 'ignore', 'inherit'],
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', NODE_ENV: 'production', SITE_URL: `https://${LIAR}`, DOCS_SOURCE: 'snapshot', CMS_API_KEY: '' },
  })
  process.on('exit', () => proc?.kill())
  for (let i = 0; i < 150 && !(await fetch(`${local}/healthz`).then((r) => r.ok, () => false)); i++) await new Promise((r) => setTimeout(r, 100))
  const sitemap = (await read('/sitemap.xml')).body
  site.set('sitemap.xml', sitemap)
  site.set('robots.txt', (await read('/robots.txt')).body)
  for (const [, loc] of sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)) {
    const path = new URL(loc!).pathname
    site.set(path === '/' ? 'index.html' : `${path.slice(1)}.html`, (await read(path)).body)
  }
  site.set('404.html', (await read('/nope-not-a-page')).body)
  const markdown = [...sitemap.matchAll(/<loc>[^<]+(\/docs\/api\/reference[^<]*)<\/loc>/g)].map((m) => `/llms.mdx${m[1]}.md`)
  for (const path of ['/openapi.json', '/llms.txt', '/docs/_search?q=snapshots', ...markdown]) others.set(path, (await read(path)).body)
  proc.kill()
}
