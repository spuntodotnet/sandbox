import { type Locale, locales, ogLocale, siteUrl } from '../lib/shared'

// What a page says of itself to search engines and to whoever shares its link: its address (canonical), the same page
// in its other languages (hreflang), its picture (Open Graph, X's card). Every address absolute on the production
// origin (`siteUrl`), never the request's host: a static export has no request, and a preview's host isn't what a
// share or an index should point to. Hoisted into <head> by React; the title, description, site name and type are the
// layout's (components/layout.tsx).

export type OgImage = { path: string; width: number; height: number; alt: string; type: 'image/png' | 'image/jpeg' }

/** The site's own picture, in each language (public/og.png, og-fr.png: made by scripts/og-image.mjs from
    components/og-card.tsx). Its `alt` says what it shows, in its language. */
export const SITE_IMAGE: Record<Locale, OgImage> = {
  en: {
    path: '/og.png',
    width: 1200,
    height: 630,
    alt: 'Spunto Sandbox — Firecracker microVMs, on your own machine. curl -fsSL https://sandbox.spunto.net/install.sh | sudo sh',
    type: 'image/png',
  },
  fr: {
    path: '/og-fr.png',
    width: 1200,
    height: 630,
    alt: 'Spunto Sandbox — Des microVM Firecracker, sur votre propre machine. curl -fsSL https://sandbox.spunto.net/install.sh | sudo sh',
    type: 'image/png',
  },
}

export function OpenGraph(props: {
  path: string
  locale: Locale
  image: OgImage
  /** The page in each language it exists in, English first (it is also `x-default`). Default: this one, in English. */
  languages?: Partial<Record<Locale, string>>
}) {
  const url = `${siteUrl}${props.image.path}`
  const languages = props.languages ?? { [props.locale]: props.path }
  const fallback = languages.en ?? props.path
  return (
    <>
      <link rel="canonical" href={`${siteUrl}${props.path}`} />
      {locales.map((l) => languages[l] && <link key={l} rel="alternate" hrefLang={l} href={`${siteUrl}${languages[l]}`} />)}
      <link rel="alternate" hrefLang="x-default" href={`${siteUrl}${fallback}`} />
      <meta property="og:url" content={`${siteUrl}${props.path}`} />
      <meta property="og:locale" content={ogLocale[props.locale]} />
      {locales.map((l) => l !== props.locale && languages[l] && <meta key={l} property="og:locale:alternate" content={ogLocale[l]} />)}
      <meta property="og:image" content={url} />
      <meta property="og:image:type" content={props.image.type} />
      <meta property="og:image:width" content={String(props.image.width)} />
      <meta property="og:image:height" content={String(props.image.height)} />
      <meta property="og:image:alt" content={props.image.alt} />
      <meta name="twitter:image" content={url} />
      <meta name="twitter:image:alt" content={props.image.alt} />
    </>
  )
}
