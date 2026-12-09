import { Backdrop, Emphasis } from '@spunto/design-system/marketing'
import { Scene3D } from '@spunto/design-system/three'
import { HOME, type Locale } from '../lib/home'
import { Mark } from './icons'

// The site's Open Graph image in each language (public/og.png, public/og-fr.png), as a page of its own: 1200 × 630, the home's hero on the product's field
// — the mark and the name, the promise, the install line, the 3D fleet. Served by the dev server only (/_og, app.tsx),
// where scripts/og-image.mjs captures it with a headless Chrome; never exported. Its words are the home's (lib/home.ts).

export const OG_SIZE = { width: 1200, height: 630 }

export function OgCard({ locale }: { locale: Locale }) {
  const { hero } = HOME
  return (
    <div
      id="og-card"
      data-product="sandbox"
      data-surface="field"
      className="dark relative isolate flex overflow-hidden bg-surface text-surface-foreground"
      style={OG_SIZE}
    >
      <Backdrop kind="dots" origin="bottom-right" />
      <div className="absolute -right-24 top-1/2 h-[560px] w-[720px] -translate-y-1/2">
        <Scene3D scene="fleet" fill interactive={false} className="h-full w-full" />
      </div>
      <div className="relative flex w-[700px] flex-col px-16 py-14">
        <span className="flex items-center gap-3 text-[26px] font-semibold tracking-tight [&_svg]:size-9">
          <Mark />
          Spunto Sandbox
        </span>
        <p className="mt-auto whitespace-nowrap font-mono text-[13px] uppercase tracking-[0.18em] text-surface-accent">{hero.kicker[locale]}</p>
        <h1 className="mt-5 max-w-[560px] font-display text-[66px] leading-[0.98] tracking-[-0.025em] text-balance">
          <Emphasis text={hero.title[locale]} />
        </h1>
        <p className="mt-9 w-fit rounded-[10px] border border-white/12 bg-code-surface whitespace-nowrap px-5 py-3.5 font-mono text-[15px] text-stone-200">
          <span className="text-(--signal)">$ </span>
          {hero.command}
        </p>
      </div>
    </div>
  )
}
