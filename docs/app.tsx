import { createApp } from '@spunto/boiler'
import type { Context } from 'hono'
import { DocsPage } from './components/docs-page'
import { HomePage } from './components/home-page'
import { Layout } from './components/layout'
import { NotFoundPage } from './components/not-found'
import { OgCard } from './components/og-card'
import { llmsIndex, pageByUrl, pageMarkdown, pages, searchIndex } from './lib/docs'
import { ogImage } from './lib/og'
import { HOME } from './lib/home'
import { appName, homePath, locales, siteUrl } from './lib/shared'

// sandbox.spunto.net: the home (components/home-page.tsx, the design system's landing blocks over lib/home.ts), the docs (content/docs, MDX), and what search
// engines and LLMs read — every path a GET, exported as files by `vite build` (vite.config.ts) and served by nginx.
const app = createApp({ layout: Layout })

// The home in each language (lib/home.ts): / in English, /fr in French. The docs are in English only.
for (const locale of locales)
  app.get(homePath(locale), (c) => c.render(<HomePage locale={locale} />, { title: HOME.meta.title[locale], description: HOME.meta.description[locale] }))

// The Open Graph card in each language, for scripts/og-image.mjs to capture into public/og.png and og-fr.png: on the
// dev server only, never exported.
if (import.meta.env.DEV)
  for (const locale of locales) app.get(`/_og/${locale}`, (c) => c.render(<OgCard locale={locale} />, { title: 'Open Graph card' }))

app.get('/docs', (c) => doc(c.req.path, c))
app.get('/docs/:slug{.+}', (c) => doc(c.req.path, c))
function doc(url: string, c: Context) {
  const page = pageByUrl.get(url)
  if (!page) return c.notFound()
  return c.render(<DocsPage page={page} />, { title: `${page.title} — ${appName}`, description: page.description })
}

// The search box's index (components/search.tsx), fetched at its first keystroke.
app.get('/api/search', (c) => c.json(searchIndex()))

// https://llmstxt.org: the docs as an index, in full, and each page as markdown — at fumadocs' addresses.
app.get('/llms.txt', (c) => c.text(llmsIndex(appName)))
app.get('/llms-full.txt', (c) => c.text(pages.map(pageMarkdown).join('\n\n')))
app.get('/llms.mdx/:path{.+\\.md}', (c) => {
  const page = pageByUrl.get(`/${c.req.param('path').slice(0, -'.md'.length)}`)
  return page ? c.body(pageMarkdown(page), 200, { 'content-type': 'text/markdown; charset=utf-8' }) : c.notFound()
})

app.get('/og/:path{.+}/image.png', async (c) => {
  const page = pageByUrl.get(`/${c.req.param('path')}`)
  if (!page) return c.notFound()
  const png = await ogImage({ title: page.title, description: page.description, site: appName })
  return c.body(new Uint8Array(png), 200, { 'content-type': 'image/png' })
})

app.get('/robots.txt', (c) => c.text(`User-Agent: *\nAllow: /\n\nSitemap: ${siteUrl}/sitemap.xml\n`))
// Every page of the site, for search engines (submitted in Search Console, property sc-domain:spunto.net): the home in
// both languages, each naming the other (xhtml:link, as the pages' hreflang do), and the docs.
app.get('/sitemap.xml', (c) => {
  const homes = locales.map((l) => `<xhtml:link rel="alternate" hreflang="${l}" href="${siteUrl}${homePath(l)}"/>`)
  const xDefault = `<xhtml:link rel="alternate" hreflang="x-default" href="${siteUrl}${homePath('en')}"/>`
  const url = (loc: string, priority: number, alternates: string[] = []) =>
    `<url>\n<loc>${loc}</loc>\n${alternates.map((a) => `${a}\n`).join('')}<changefreq>weekly</changefreq>\n<priority>${priority}</priority>\n</url>`
  const urls = [
    ...locales.map((l) => url(`${siteUrl}${homePath(l)}`, 1, [...homes, xDefault])),
    ...pages.map((p) => url(`${siteUrl}${p.url}`, 0.8)),
  ]
  return c.body(
    `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">\n${urls.join('\n')}\n</urlset>\n`,
    200,
    { 'content-type': 'application/xml' },
  )
})

// 404.html in the export: nginx serves it for a path it doesn't have.
app.notFound((c) => c.render(<NotFoundPage />, { title: `Not Found — ${appName}`, status: 404 }))

export default app
