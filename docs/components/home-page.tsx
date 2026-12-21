import {
  Band,
  Compare,
  Cta,
  CtaBand,
  Faq,
  FeatureGrid,
  FeatureSplit,
  Hero,
  SectionHeading,
  Stats,
  Steps,
} from '@spunto/design-system/marketing'
import { Scene3D } from '@spunto/design-system/three'
import { type Action, type Fact, HOME, type Locale } from '../lib/home'
import { MEASURED_ON } from '../lib/session'
import { homePath } from '../lib/shared'
import { Code } from './code'
import { SandboxBox } from './icons'
import { JsonLd, homeJsonLd } from './json-ld'
import { OpenGraph, SITE_IMAGE } from './open-graph'
import { SessionTerminal } from './session-terminal'
import { SiteFrame } from './site-chrome'

// The home (/), composed of the design system's landing blocks (`@spunto/design-system/marketing`); its words, links
// and figures are lib/home.ts, in both languages — the site serves the English. Bands alternate the product's field
// (emerald) and the paper, the page closes on its signal (coral). Rendered on the server: the 3D fleet (`Scene3D`,
// loaded when it nears the screen) and the terminal (components/session-terminal.tsx) are the only islands.

function Actions({ actions, locale }: { actions: Action[]; locale: Locale }) {
  return actions.map((a) => (
    <Cta key={a.href} href={a.href} variant={a.variant ?? 'primary'}>
      {a.label[locale]}
    </Cta>
  ))
}

const stats = (facts: Fact[], locale: Locale) => facts.map((f) => ({ value: f.value[locale], label: f.label[locale] }))
// One note under a set of figures, in the page's language: their `source`s say the same thing five times, in English.
const Note = ({ children }: { children: string }) => <p className="mt-6 max-w-4xl text-sm text-surface-muted">{children}</p>

export function HomePage({ locale = 'en' }: { locale?: Locale }) {
  const { hero, session, how, measured, metal, why, box, needs, sdk, faq, family, start } = HOME
  return (
    <SiteFrame locale={locale} languages={{ en: homePath('en'), fr: homePath('fr') }}>
      <OpenGraph path={homePath(locale)} locale={locale} languages={{ en: homePath('en'), fr: homePath('fr') }} image={SITE_IMAGE[locale]} />
      <JsonLd data={homeJsonLd(locale)} />

      <Hero
        id="hero"
        layout="split"
        surface="field"
        kicker={hero.kicker[locale]}
        title={hero.title[locale]}
        lede={hero.lede[locale]}
        command={hero.command}
        lang={locale}
        actions={<Actions actions={hero.actions} locale={locale} />}
        visual={<Scene3D scene="fleet" className="w-full" />}
      />

      <Band id="session" surface="paper">
        <SectionHeading title={session.title[locale]} />
        <FeatureSplit
          className="mt-12 md:mt-16"
          layout="wide"
          kicker={session.kicker[locale]}
          title={session.heading[locale]}
          text={session.text[locale]}
          visual={
            <div data-surface="field" className="relative isolate overflow-hidden rounded-[calc(var(--radius)*3)] bg-surface p-4 md:p-10">
              <div aria-hidden className="night-glow-a absolute -top-1/3 -right-1/4 -z-10 h-[90%] w-[70%] opacity-40 bg-[radial-gradient(closest-side,var(--signal),transparent)]" />
              <SessionTerminal caption={`${session.measured[locale]} · ${MEASURED_ON}`} />
            </div>
          }
        />
      </Band>

      <Band id="how" surface="field" backdrop="dots" backdropOrigin="top-right">
        <SectionHeading title={how.title[locale]} />
        <Steps numbering="padded" className="mt-12 md:mt-16 [&_pre]:whitespace-pre-wrap [&_pre]:break-words" items={how.steps.map((s) => ({ title: s.title[locale], text: s.text[locale], command: s.command }))} />
      </Band>

      <Band id="measured" surface="paper">
        <SectionHeading title={measured.title[locale]} />
        <Stats className="mt-12 md:mt-16 lg:[&>dl]:grid-cols-5 [&_dd]:whitespace-nowrap lg:[&_dd]:text-[clamp(2.2rem,3.4vw,3.2rem)]" items={stats(measured.facts, locale)} />
        <Note>{measured.note[locale]}</Note>
      </Band>

      <Band id="metal" surface="field">
        <SectionHeading title={metal.title[locale]} />
        <Stats className="mt-12 md:mt-16" variant="cards" items={stats(metal.facts, locale)} />
        <Note>{metal.note[locale]}</Note>
      </Band>

      <Band id="why" surface="paper">
        <SectionHeading title={why.title[locale]} lede={why.lede[locale]} />
        <Compare
          className="mt-12 md:mt-16"
          them={why.them[locale]}
          us={why.us[locale]}
          rows={why.rows.map((r) => ({ label: r.label[locale], them: r.them[locale], us: r.us[locale] }))}
          source={why.note[locale]}
        />
      </Band>

      <Band id="box" surface="field" backdrop="grid" backdropOrigin="bottom-left">
        <SectionHeading title={box.title[locale]} />
        <FeatureGrid
          className="mt-12 md:mt-16"
          variant="card"
          items={box.items.map((it, i) => ({
            title: it.title[locale],
            text: it.text[locale],
            visual: i === 0 ? <SandboxBox className="h-20 w-20" /> : undefined,
          }))}
        />
      </Band>

      <Band id="needs" surface="paper">
        <SectionHeading title={needs.title[locale]} lede={needs.lede[locale]} />
        <FeatureGrid className="mt-12 md:mt-16" variant="card" columns={4} items={needs.items.map((it) => ({ title: it.title[locale], text: it.text[locale] }))} />
      </Band>

      <Band id="sdk" surface="field">
        <div className="grid items-center gap-10 lg:grid-cols-[0.9fr_1.2fr] lg:gap-16">
          <SectionHeading title={sdk.title[locale]} lede={sdk.lede[locale]} />
          <Code code={sdk.code} filename={sdk.caption[locale]} />
        </div>
      </Band>

      <Band id="faq" surface="paper">
        <Faq openFirst title={faq.title[locale]} items={faq.items.map((it) => ({ q: it.q[locale], a: it.a[locale] }))} />
      </Band>

      <Band id="family" surface="field">
        <SectionHeading title={family.title[locale]} lede={family.lede[locale]} />
        <ul className="mt-12 grid gap-3 sm:grid-cols-2 lg:grid-cols-4 md:mt-16">
          {family.products.map((p) => (
            <li key={p.id} className="flex">
              {/* Each in its own colours: its paint (`data-product`), on its field. */}
              <a
                href={p.href[locale]}
                data-product={p.id}
                data-surface="field"
                className="group flex min-h-52 flex-1 flex-col rounded-[calc(var(--radius)*2)] border border-surface-line bg-surface p-5 text-surface-foreground transition-transform hover:-translate-y-0.5"
              >
                <span className="flex items-center justify-between gap-3">
                  <span className="font-mono text-[10.5px] uppercase tracking-[0.12em] text-surface-muted">{p.kind[locale]}</span>
                  <span aria-hidden className="flex h-4 shrink-0 overflow-hidden rounded-[2px] border border-white/20">
                    <span className="w-4 bg-(--field)" />
                    <span className="w-4 bg-(--signal)" />
                  </span>
                </span>
                <span className="mt-7 font-display text-2xl leading-tight">{p.name}</span>
                <span className="mt-2 flex-1 text-[15px] leading-snug text-surface-muted">{p.promise[locale]}</span>
                <span className="mt-4 text-[13px] font-semibold text-(--signal)">{family.look[locale]}</span>
              </a>
            </li>
          ))}
        </ul>
      </Band>

      <CtaBand id="start" title={start.title[locale]} lede={start.lede[locale]} actions={<Actions actions={start.actions} locale={locale} />} />
    </SiteFrame>
  )
}
