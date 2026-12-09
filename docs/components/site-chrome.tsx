import { type CtaLinkProps, SiteFooter, SiteHeader } from '@spunto/design-system/marketing'
import { Search } from 'lucide-react'
import type { ReactNode } from 'react'
import { CHROME, type Locale } from '../lib/home'
import { githubUrl, homePath, locales } from '../lib/shared'
import { ThemeToggle } from './docs-shell'
import { GitHubIcon, Title } from './icons'

// The frame of the pages that aren't the docs (the home, the 404): the design system's bar and footer
// (`SiteHeader`, `SiteFooter`), rendered on the server, in the product's colours (`data-product="sandbox"`). The docs
// keep their own frame (components/docs-shell.tsx: the sidebar is their bar). The search and the theme are the same
// buttons as there, their behaviour delegated (components/search.tsx, components/interactions.tsx).

/** A link of the bar or the footer: one to another site opens in a new tab, as the old bar's did. */
function link({ href, className, children }: CtaLinkProps) {
  return /^https?:/.test(href) ? (
    <a href={href} className={className} rel="noreferrer noopener" target="_blank">
      {children}
    </a>
  ) : (
    <a href={href} className={className}>
      {children}
    </a>
  )
}

const iconButton =
  'inline-flex items-center justify-center rounded-md transition-colors duration-100 hover:bg-surface-raised hover:text-surface-foreground'

/** The page in the other language: a link per language (`hreflang`), the current one marked. */
function Languages({ locale, languages }: { locale: Locale; languages: Record<Locale, string> }) {
  return (
    <nav aria-label={CHROME.language[locale]} className="inline-flex items-center rounded-full border border-surface-line p-0.5 font-mono text-[11px] uppercase">
      {locales.map((l) => (
        <a
          key={l}
          href={languages[l]}
          hrefLang={l}
          lang={l}
          aria-current={l === locale ? 'page' : undefined}
          className="rounded-full px-2 py-1 text-surface-muted transition-colors hover:text-surface-foreground aria-[current=page]:bg-surface-raised aria-[current=page]:text-surface-foreground"
        >
          {l}
        </a>
      ))}
    </nav>
  )
}

function Utilities({ locale, languages }: { locale: Locale; languages: Record<Locale, string> }) {
  return (
    <>
      <Languages locale={locale} languages={languages} />
      <button
        type="button"
        data-search
        aria-label={CHROME.search[locale]}
        className="inline-flex w-56 items-center gap-2 rounded-full border border-surface-line bg-surface-raised p-1.5 ps-2.5 text-sm text-surface-muted transition-colors hover:text-surface-foreground"
      >
        <Search className="size-4" />
        {CHROME.search[locale]}
        <span className="ms-auto inline-flex gap-0.5 font-mono text-xs">
          <kbd className="rounded-md border border-surface-line bg-surface px-1.5" data-mod-key>
            Ctrl
          </kbd>
          <kbd className="rounded-md border border-surface-line bg-surface px-1.5">K</kbd>
        </span>
      </button>
      <ThemeToggle className="rounded-full border-surface-line *:rounded-full!" />
      <a href={githubUrl} rel="noreferrer noopener" target="_blank" aria-label="GitHub" className={`${iconButton} p-1.5 [&_svg]:size-5`}>
        <GitHubIcon />
      </a>
    </>
  )
}

const HOMES = { en: homePath('en'), fr: homePath('fr') }

/** `languages`: this page in each language — by default (a page in English only, the 404), the home in each. */
export function SiteFrame({ children, locale = 'en', languages = HOMES }: { children: ReactNode; locale?: Locale; languages?: Record<Locale, string> }) {
  return (
    <div data-product="sandbox" className="flex flex-1 flex-col">
      <SiteHeader
        logo={
          <a href={homePath(locale)} className="text-surface-foreground">
            <Title />
          </a>
        }
        links={[
          { label: CHROME.docs[locale], href: '/docs' },
          { label: 'Spunto Cloud', href: 'https://spunto.net' },
        ]}
        utilities={<Utilities locale={locale} languages={languages} />}
        menuLabel={CHROME.menu[locale]}
        renderLink={link}
      />
      <main id="nd-home-layout" className="flex flex-1 flex-col">
        {children}
      </main>
      <SiteFooter
        logo={
          <a href={homePath(locale)} className="text-surface-foreground">
            <Title />
          </a>
        }
        tagline={CHROME.tagline[locale]}
        columns={CHROME.columns.map((c) => ({ title: c.title[locale], links: c.links.map((l) => ({ label: l.label[locale], href: l.href })) }))}
        bottom={<span>{CHROME.license[locale]}</span>}
        renderLink={link}
      />
    </div>
  )
}
