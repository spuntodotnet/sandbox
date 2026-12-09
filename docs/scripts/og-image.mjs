// Makes public/og.png, the site's Open Graph image: the dev server renders components/og-card.tsx at /_og (app.tsx),
// a headless Chrome captures it at its exact size (1200 × 630), still (prefers-reduced-motion: the 3D fleet draws its
// one frame). Run it again when the card or the home's hero changes, and commit the PNG:
//   npm run og-image        (once: npx playwright install chromium)
import { stat } from 'node:fs/promises'
import { chromium } from 'playwright'
import { createServer } from 'vite'

const root = new URL('..', import.meta.url).pathname
const out = new URL('../public/og.png', import.meta.url).pathname
const MAX = 300 * 1024

const server = await createServer({ root, server: { port: 0 }, logLevel: 'warn' })
await server.listen()
const browser = await chromium.launch()
try {
  const page = await browser.newPage({ viewport: { width: 1200, height: 630 }, deviceScaleFactor: 1, reducedMotion: 'reduce' })
  await page.goto(new URL('/_og', server.resolvedUrls.local[0]).href, { waitUntil: 'load', timeout: 180_000 }) // a cold dev server compiles the app first
  await page.waitForSelector('#og-card canvas', { timeout: 60_000 })
  await page.evaluate(() => document.fonts.ready)
  // The dev server injects the CSS after the page: the scene, which read its colours at once, reads them again when
  // the card's paint attributes change (Scene3D watches them).
  await page.waitForTimeout(1000)
  await page.evaluate(() => document.getElementById('og-card').setAttribute('data-product', 'sandbox'))
  await page.waitForTimeout(1500)
  await page.locator('#og-card').screenshot({ path: out, type: 'png' })
} finally {
  await browser.close()
  await server.close()
}
const { size } = await stat(out)
console.log(`public/og.png: 1200 × 630, ${Math.round(size / 1024)} KB`)
if (size > MAX) throw new Error(`public/og.png is over ${MAX / 1024} KB: share previews may drop it`)
