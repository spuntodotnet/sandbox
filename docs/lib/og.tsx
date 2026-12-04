// A page's Open Graph image (/og/docs/…/image.png), drawn at build time as fumadocs drew it (its `generateOGImage`):
// the title, the description, the site's name — by satori (an SVG from the elements below) and resvg (the PNG).
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const font = (weight: number) => readFile(require.resolve(`@fontsource/geist-sans/files/geist-sans-latin-${weight}-normal.woff`))

const primary = 'rgb(255,150,255)'
const primaryLine = 'rgba(255,150,255,0.3)'

export async function ogImage(page: { title: string; description: string; site: string }) {
  const [{ default: satori }, { Resvg }, regular] = await Promise.all([import('satori'), import('@resvg/resvg-js'), font(400)])
  const svg = await satori(
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        width: 1200,
        height: 630,
        boxSizing: 'border-box',
        color: 'white',
        padding: '4rem',
        backgroundColor: '#0c0c0c',
        borderBottom: `18px solid ${primaryLine}`,
      }}
    >
      <p style={{ fontWeight: 800, fontSize: '82px', margin: 0 }}>{page.title}</p>
      <p
        style={{
          fontSize: '52px',
          color: 'rgba(240,240,240,0.8)',
          margin: 0,
          marginTop: '16px',
          paddingBottom: '28px',
          borderBottom: `10px dashed ${primaryLine}`,
        }}
      >
        {page.description}
      </p>
      <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: '20px', marginTop: 'auto', color: primary }}>
        <svg width="56" height="56" viewBox="0 0 24 24" fill="none">
          <circle cx="12" cy="12" r="11" stroke={primary} strokeWidth="2" />
        </svg>
        <p style={{ fontSize: '56px', fontWeight: 600, margin: 0 }}>{page.site}</p>
      </div>
    </div>,
    {
      width: 1200,
      height: 630,
      fonts: [
        // one weight, as the images fumadocs made had: its titles were drawn regular
        { name: 'Geist', data: regular, weight: 400, style: 'normal' },
      ],
    },
  )
  return new Resvg(svg).render().asPng()
}
