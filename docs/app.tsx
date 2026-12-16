import { createApp } from '@spunto/boiler'
import { docsRoutes } from '@spunto/boiler/docs'
import { components } from './components/docs-page'
import { HomePage } from './components/home-page'
import { Layout } from './components/layout'
import { NotFoundPage } from './components/not-found'
import { OgCard } from './components/og-card'
import { DOCS_BASE, descriptionOf, docs, hrefOf, pagesOf } from './lib/docs'
import { HOME } from './lib/home'
import { markdownOf } from './lib/llms'
import { server } from './lib/server'
import { appName, homePath, locales, siteUrl } from './lib/shared'

// sandbox.spunto.net: the home (components/home-page.tsx, the design system's landing blocks over lib/home.ts), the docs
// (written in Spunto CMS, served by @spunto/boiler/docs: lib/docs.ts), and what search engines and LLMs read. A Boiler
// app on a Node server (`boiler start`: ../Dockerfile), like the other Spunto sites.
const app = createApp({ layout: Layout })

// /healthz, /install.sh and the RUM's /o2/…: lib/server.ts
app.route('/', server)

// The home in each language (lib/home.ts): / in English, /fr in French. The docs are in English only.
for (const locale of locales)
  app.get(homePath(locale), (c) => c.render(<HomePage locale={locale} />, { title: HOME.meta.title[locale], description: HOME.meta.description[locale] }))

// The Open Graph card in each language, for scripts/og-image.mjs to capture into public/og.png and og-fr.png: on the
// dev server only.
if (import.meta.env.DEV)
  for (const locale of locales) app.get(`/_og/${locale}`, (c) => c.render(<OgCard locale={locale} />, { title: 'Open Graph card' }))

// The docs: /docs (the introduction), /docs/<slug>, their images (/docs/files/<id>) and their search (/docs/_search).
app.route(
  DOCS_BASE,
  docsRoutes(docs, {
    title: appName,
    separator: ' — ',
    components,
    description: descriptionOf,
    origin: siteUrl,
    labels: { notFound: 'Not found', search: 'Search', docs: 'Documentation', unavailable: 'The docs are loading, try again in a moment.' },
  }),
)

// https://llmstxt.org: the docs as an index, in full, and each page as markdown — /llms.mdx/docs/<slug>.md as fumadocs
// had them.
app.get('/llms.txt', async (c) => {
  const snapshot = await docs.current()
  const lines = [`# ${appName}`, '']
  let section: string | null | undefined
  for (const p of snapshot ? pagesOf(snapshot) : []) {
    if (p.section !== section && p.section) lines.push('', `- **${p.section}**`)
    section = p.section
    lines.push(`- [${p.title}](${siteUrl}/llms.mdx${hrefOf(p)}.md): ${descriptionOf(p)}`)
  }
  return c.text(`${lines.join('\n').trim()}\n`)
})
app.get('/llms-full.txt', async (c) => {
  const snapshot = await docs.current()
  return c.text((snapshot ? pagesOf(snapshot) : []).map((p) => `# ${p.title} (${hrefOf(p)})\n\n${markdownOf(p, snapshot!)}\n`).join('\n\n'))
})
app.get('/llms.mdx/:path{.+\\.md}', async (c) => {
  const snapshot = await docs.current()
  const url = `/${c.req.param('path').slice(0, -'.md'.length)}`
  const page = snapshot && pagesOf(snapshot).find((p) => hrefOf(p) === url)
  return page ? c.body(`# ${page.title} (${url})\n\n${markdownOf(page, snapshot)}\n`, 200, { 'content-type': 'text/markdown; charset=utf-8' }) : c.notFound()
})

app.get('/robots.txt', (c) => c.text(`User-Agent: *\nAllow: /\n\nSitemap: ${siteUrl}/sitemap.xml\n`))
// Every page of the site, for search engines (submitted in Search Console, property sc-domain:spunto.net): the home in
// both languages, each naming the other (xhtml:link, as the pages' hreflang do), and the docs.
app.get('/sitemap.xml', async (c) => {
  const snapshot = await docs.current()
  const homes = locales.map((l) => `<xhtml:link rel="alternate" hreflang="${l}" href="${siteUrl}${homePath(l)}"/>`)
  const xDefault = `<xhtml:link rel="alternate" hreflang="x-default" href="${siteUrl}${homePath('en')}"/>`
  const url = (loc: string, priority: number, alternates: string[] = [], lastmod?: string | null) =>
    `<url>\n<loc>${loc}</loc>\n${alternates.map((a) => `${a}\n`).join('')}${lastmod ? `<lastmod>${lastmod}</lastmod>\n` : ''}<changefreq>weekly</changefreq>\n<priority>${priority}</priority>\n</url>`
  const urls = [
    ...locales.map((l) => url(`${siteUrl}${homePath(l)}`, 1, [...homes, xDefault])),
    ...(snapshot ? pagesOf(snapshot) : []).map((p) => url(`${siteUrl}${hrefOf(p)}`, 0.8, [], p.updatedAt)),
  ]
  return c.body(
    `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">\n${urls.join('\n')}\n</urlset>\n`,
    200,
    { 'content-type': 'application/xml' },
  )
})

app.notFound((c) => c.render(<NotFoundPage />, { title: `Not Found — ${appName}`, status: 404 }))

export default app
