import { type CtaLinkProps, SiteFooter, SiteHeader, SiteLocaleSwitch, SiteLogo, SiteThemeToggle } from '@spunto/design-system/marketing'
import type { ReactNode } from 'react'
import { CHROME, type Locale } from '../lib/home'
import { githubUrl, homePath, locales } from '../lib/shared'
import { GitHubIcon } from './icons'

// The frame of the pages that aren't the docs (the home, the 404): the design system's bar and footer
// (`SiteHeader`, `SiteFooter`), rendered on the server, in the product's colours (`data-product="sandbox"`). The docs
// keep their own frame (the design system's `DocsLayout`: the sidebar is their bar). The theme toggle's behaviour is delegated
// (components/interactions.tsx); the docs' search is the design system's, in the docs' own frame.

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

function Utilities({ locale, languages }: { locale: Locale; languages: Record<Locale, string> }) {
  return (
    <>
      <SiteLocaleSwitch current={locale} locales={locales.map((l) => ({ lang: l, href: languages[l] }))} />
      <SiteThemeToggle lang={locale} />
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
        overlay
        surface="field"
        scrolledSurface="field"
        logo={<SiteLogo product="Sandbox" href={homePath(locale)} renderLink={link} />}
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
        surface="field"
        logo={<SiteLogo product="Sandbox" size="sm" href={homePath(locale)} renderLink={link} />}
        tagline={CHROME.tagline[locale]}
        columns={CHROME.columns.map((c) => ({ title: c.title[locale], links: c.links.map((l) => ({ label: l.label[locale], href: l.href })) }))}
        bottom={<span>{CHROME.license[locale]}</span>}
        renderLink={link}
      />
    </div>
  )
}
