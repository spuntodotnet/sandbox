import { siteUrl } from '../lib/shared'

// What a page says of itself to whoever shares its link (Open Graph, X's card): its address and its picture, absolute
// on the production origin (`siteUrl`, never the request's host: a static export has no request, and a preview's host
// isn't what a share should point to). Hoisted into <head> by React; the title, description, site name, type and
// locale are the layout's (components/layout.tsx).

export type OgImage = { path: string; width: number; height: number; alt: string; type: 'image/png' | 'image/jpeg' }

/** The site's own picture (public/og.png, made by scripts/og-image.mjs from components/og-card.tsx). */
export const SITE_IMAGE: OgImage = {
  path: '/og.png',
  width: 1200,
  height: 630,
  alt: 'Spunto Sandbox — Firecracker microVMs, on your own machine. curl -fsSL https://sandbox.spunto.net/install.sh | sudo sh',
  type: 'image/png',
}

export function OpenGraph({ path, image }: { path: string; image: OgImage }) {
  const url = `${siteUrl}${image.path}`
  return (
    <>
      <link rel="canonical" href={`${siteUrl}${path}`} />
      <meta property="og:url" content={`${siteUrl}${path}`} />
      <meta property="og:image" content={url} />
      <meta property="og:image:type" content={image.type} />
      <meta property="og:image:width" content={String(image.width)} />
      <meta property="og:image:height" content={String(image.height)} />
      <meta property="og:image:alt" content={image.alt} />
      <meta name="twitter:image" content={url} />
      <meta name="twitter:image:alt" content={image.alt} />
    </>
  )
}
