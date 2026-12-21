// What search engines read of the site, on the build served as production does (lib/built-site.ts: `npm run build` first). Each public page: its
// content in the HTML, one <h1> and headings that don't skip a level, a title and a description of its own, its
// language, a canonical and its hreflang (en, fr, x-default) on the production origin; the home in both languages,
// with its JSON-LD saying what the page says; the sitemap, robots.txt, and a real 404.
import { describe, expect, it } from 'vitest'
import { built, site } from './built-site'
import { HOME, type Locale } from './home'
import { STEPS } from './session'
import { siteUrl } from './shared'

const read = (f: string) => site.get(f) ?? ''
const files = [...site.keys()].filter((f) => f.endsWith('.html'))
const pages = files.filter((f) => f !== '404.html')
/** A file's address: index.html is /, docs.html /docs, docs/cli.html /docs/cli. */
const pathOf = (f: string) => (f === 'index.html' ? '/' : `/${f.slice(0, -'.html'.length)}`)
const HOMES: Record<Locale, string> = { en: 'index.html', fr: 'fr.html' }

const decode = (s: string) =>
  s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'")
/** The page's text, as a crawler without JavaScript reads it: no script, no style, no tag. */
const text = (html: string) =>
  decode(html.replace(/<script\b[\s\S]*?<\/script>|<style\b[\s\S]*?<\/style>/g, ' ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ')
const meta = (html: string, key: string) => {
  const tag = [...html.matchAll(/<meta\b[^>]*>/g)].map((m) => m[0]).find((t) => t.includes(`"${key}"`))
  return tag && decode(/content="([^"]*)"/.exec(tag)?.[1] ?? '')
}
const links = (html: string, rel: string) =>
  [...html.matchAll(/<link\b[^>]*>/g)].map((m) => m[0]).filter((t) => t.includes(`rel="${rel}"`))
const attr = (tag: string, name: string) => new RegExp(`\\s${name}="([^"]*)"`, 'i').exec(tag)?.[1]
const absolute = (url: string | undefined) => expect(url, `${url}: not on ${siteUrl}`).toMatch(new RegExp(`^${siteUrl.replaceAll('.', '\\.')}(/|$)`))

describe('SEO', () => {
  it('reads a build (npm run build)', () => {
    expect(built, 'dist/: run `npm run build` before the tests').toBe(true)
    expect(pages).toEqual(expect.arrayContaining(['index.html', 'fr.html', 'docs.html', 'docs/quickstart.html']))
  })

  it.each(pages)('%s: one h1, headings in order, a title, a description, a canonical, hreflang', (f) => {
    const html = read(f)
    const levels = [...html.matchAll(/<h([1-6])[\s>]/g)].map((m) => Number(m[1]))
    expect(levels.filter((l) => l === 1), 'one <h1>').toHaveLength(1)
    expect(levels[0], 'the <h1> first').toBe(1)
    levels.forEach((l, i) => i && expect(l - levels[i - 1], `h${levels[i - 1]} then h${l}: a level skipped`).toBeLessThanOrEqual(1))

    expect(/<title>[^<]{10,}<\/title>/.test(html), '<title>').toBe(true)
    expect(meta(html, 'description')?.length ?? 0, 'meta description').toBeGreaterThan(30)

    const lang = /<html lang="([a-z]{2})"/.exec(html)?.[1]
    expect(lang).toBe(f === HOMES.fr ? 'fr' : 'en')
    const canonical = attr(links(html, 'canonical')[0] ?? '', 'href')
    expect(canonical).toBe(`${siteUrl}${pathOf(f) === '/' ? '/' : pathOf(f)}`)
    expect(meta(html, 'og:url')).toBe(canonical)
    expect(meta(html, 'og:locale')).toBe(lang === 'fr' ? 'fr_FR' : 'en_US')

    const hreflang: Record<string, string | undefined> = Object.fromEntries(links(html, 'alternate').map((t) => [attr(t, 'hreflang'), attr(t, 'href')]))
    for (const url of Object.values(hreflang)) absolute(url)
    expect(hreflang[lang!], 'hreflang of its own language: itself').toBe(canonical)
    expect(hreflang['x-default'], 'x-default').toBeDefined()
  })

  it('has a title and a description per page and per language', () => {
    const seen = (key: (h: string) => string | undefined) => pages.map((f) => key(read(f)))
    const titles = seen((h) => /<title>([^<]*)<\/title>/.exec(h)?.[1])
    expect(new Set(titles).size, 'titles').toBe(pages.length)
    expect(new Set(seen((h) => meta(h, 'description'))).size, 'descriptions').toBe(pages.length)
  })

  it.each(Object.entries(HOMES) as [Locale, string][])('the home in %s: its words in the HTML, each language naming the other', (locale, f) => {
    const html = read(f)
    const page = text(html)
    expect(/<title>([^<]*)<\/title>/.exec(html)?.[1]).toBe(decode(HOME.meta.title[locale]))
    for (const s of [HOME.hero.lede, HOME.measured.title, HOME.box.items[5].text, HOME.faq.items[6].a, HOME.start.lede])
      expect(page).toContain(s[locale].replace(/\*/g, ''))
    // the terminal is an island, but the whole session is in the HTML
    for (const step of STEPS) expect(page).toContain(step.cmd)
    // the five commands numbered 01 to 05, as the brand kit's home did; the copy button in the page's language
    expect([...html.matchAll(/>(0\d)<\/span>/g)].map((m) => m[1])).toEqual(HOME.how.steps.map((_, i) => String(i + 1).padStart(2, '0')))
    expect(html).toContain(`aria-label="${locale === 'fr' ? 'Copier la commande' : 'Copy the command'}"`)
    expect(page).toContain(locale === 'fr' ? 'votre machine' : 'your machine')
    const hreflang: Record<string, string | undefined> = Object.fromEntries(links(html, 'alternate').map((t) => [attr(t, 'hreflang'), attr(t, 'href')]))
    expect(hreflang).toEqual({ en: `${siteUrl}/`, fr: `${siteUrl}/fr`, 'x-default': `${siteUrl}/` })
    // the language switch (the design system's): a link to the other language, the current one marked
    const other = locale === 'fr' ? { href: '/', lang: 'en' } : { href: '/fr', lang: 'fr' }
    expect(html).toMatch(new RegExp(`<a [^>]*href="${other.href}"[^>]*hrefLang="${other.lang}"`))
    expect(html).toMatch(new RegExp(`aria-current="true"[^>]*lang="${locale}"`))
  })

  it.each(Object.entries(HOMES) as [Locale, string][])('the home in %s: JSON-LD for Spunto, the software and its FAQ, as the page says them', (locale, f) => {
    const html = read(f)
    const page = text(html)
    const scripts = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]))
    const graph = scripts.flatMap((s) => s['@graph'] ?? [s])
    const of = (type: string) => graph.find((n) => [n['@type']].flat().includes(type))
    expect(of('Organization')).toMatchObject({ name: 'Spunto', url: 'https://spunto.net' })
    const software = of('SoftwareApplication')
    expect(software).toMatchObject({ name: 'Spunto Sandbox', license: 'https://www.apache.org/licenses/LICENSE-2.0', codeRepository: 'https://github.com/spuntodotnet/sandbox' })
    expect([software['@type']].flat()).toContain('SoftwareSourceCode')
    expect(page).toContain(software.description)
    absolute(software.url)
    const faq = of('FAQPage')
    expect(faq.mainEntity).toHaveLength(HOME.faq.items.length)
    for (const q of faq.mainEntity) {
      expect(page).toContain(q.name)
      expect(page).toContain(q.acceptedAnswer.text)
    }
  })

  it.each(files)('%s: images with alt, width and height; links as <a href>', (f) => {
    // the markup, not the page's RSC payload (a script: its text holds `<a long random string>` of a code block)
    const html = read(f).replace(/<script\b[\s\S]*?<\/script>/g, '')
    for (const [img] of html.matchAll(/<img\b[^>]*>/g)) for (const a of ['alt', 'width', 'height']) expect(attr(img, a), `${img}: ${a}`).toBeDefined()
    for (const [a] of html.matchAll(/<a\b[^>]*>/g)) expect(attr(a, 'href'), `${a}: no href`).toBeTruthy()
    // no address of a preview or a localhost in what the head says of the page
    const head = html.slice(0, html.indexOf('</head>'))
    expect(head).not.toMatch(/(href|content)="https?:\/\/(localhost|127\.0\.0\.1|[^"/]*-\d+\.spunto\.net)[:/"]/)
  })

  it('lists every page in the sitemap, the home with its languages, and robots.txt names it', () => {
    const sitemap = read('sitemap.xml')
    const locs = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1])
    expect(locs.sort()).toEqual(pages.map((f) => `${siteUrl}${pathOf(f)}`.replace(/\/$/, siteUrl.endsWith('/') ? '' : '/')).sort())
    expect(sitemap).toContain('xmlns:xhtml="http://www.w3.org/1999/xhtml"')
    for (const [l, p] of [['en', '/'], ['fr', '/fr'], ['x-default', '/']])
      expect(sitemap).toContain(`<xhtml:link rel="alternate" hreflang="${l}" href="${siteUrl}${p}"/>`)
    expect(read('robots.txt')).toContain(`Sitemap: ${siteUrl}/sitemap.xml`)
  })

  it('answers an unknown path with a real 404 page, not the home', () => {
    const html = read('404.html')
    expect(text(html)).toContain('This page could not be found.')
    expect(links(html, 'canonical')).toHaveLength(0)
  })
})
