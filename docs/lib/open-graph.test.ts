// Every public page of the build (dist/static/**/*.html but the 404) says what a share of its link shows: an Open
// Graph image, absolute on the production origin, that is a file of the build at the size it announces. Reads the
// export: `npm run build` first (the CI builds before it tests).
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { siteUrl } from './shared'

const dist = new URL('../dist/static/', import.meta.url)
const built = existsSync(new URL('index.html', dist))
const pages = built
  ? readdirSync(dist, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.html') && f !== '404.html')
  : []

/** The `<meta>` of a page, by property or name (the first of each). */
function metas(html: string) {
  const out = new Map<string, string>()
  for (const [tag] of html.matchAll(/<meta\b[^>]*>/g)) {
    const key = /(?:property|name)="([^"]+)"/.exec(tag)?.[1]
    const content = /content="([^"]*)"/.exec(tag)?.[1]
    if (key && content !== undefined && !out.has(key)) out.set(key, content.replaceAll('&amp;', '&'))
  }
  return out
}

/** A PNG's size, from its IHDR; a JPEG's, from its first SOF. */
function imageSize(file: Buffer) {
  if (file.subarray(1, 4).toString() === 'PNG') return { width: file.readUInt32BE(16), height: file.readUInt32BE(20) }
  for (let i = 2; i < file.length; ) {
    const marker = file[i + 1]
    if (marker >= 0xc0 && marker <= 0xc3) return { width: file.readUInt16BE(i + 7), height: file.readUInt16BE(i + 5) }
    i += 2 + file.readUInt16BE(i + 2)
  }
  throw new Error('neither a PNG nor a JPEG')
}

describe('Open Graph', () => {
  it('has a build to read (npm run build)', () => {
    expect(built, 'dist/static/index.html: run `npm run build` before the tests').toBe(true)
    expect(pages).toContain('index.html')
    expect(pages).toContain('docs/quickstart.html')
  })

  it.each(pages)('%s: an absolute og:image of the build, and the rest of the card', (page) => {
    const m = metas(readFileSync(new URL(page, dist), 'utf8'))
    for (const key of ['og:title', 'og:description', 'og:url', 'og:type', 'og:site_name', 'og:locale', 'og:image:alt', 'twitter:image'])
      expect(m.get(key), key).toBeTruthy()
    expect(m.get('twitter:card')).toBe('summary_large_image')
    expect(m.get('og:url')).toMatch(new RegExp(`^${siteUrl.replaceAll('.', '\\.')}/`))

    const image = m.get('og:image') ?? ''
    expect(image, 'og:image: absolute, on the production origin').toMatch(new RegExp(`^${siteUrl.replaceAll('.', '\\.')}/.+\\.(png|jpe?g)$`))
    expect(m.get('twitter:image')).toBe(image)
    const file = new URL(`.${image.slice(siteUrl.length)}`, dist)
    expect(existsSync(file), `${image}: not a file of the build`).toBe(true)
    expect(statSync(file).size, `${image}: over 300 KB`).toBeLessThan(300 * 1024)
    const size = imageSize(readFileSync(file))
    expect(size).toEqual({ width: 1200, height: 630 })
    expect({ width: Number(m.get('og:image:width')), height: Number(m.get('og:image:height')) }).toEqual(size)
  })

  // A share of a French page shows a French card: not the English home's image, nor any page's in English.
  const french = pages.filter((f) => /<html lang="fr"/.test(readFileSync(new URL(f, dist), 'utf8')))
  it('has French pages to check (/fr)', () => expect(french).toContain('fr.html'))
  it.each(french)('%s: a picture of its own language, not the English one', (page) => {
    const image = (f: string) => metas(readFileSync(new URL(f, dist), 'utf8')).get('og:image')
    const english = new Set(pages.filter((f) => !french.includes(f)).map(image))
    expect(english.has(image(page)), `${image(page)}: the English pages' image`).toBe(false)
    expect(image(page)).toBe(`${siteUrl}/og-fr.png`)
    expect(metas(readFileSync(new URL(page, dist), 'utf8')).get('og:image:alt')).toMatch(/sur votre propre machine/)
  })
})
