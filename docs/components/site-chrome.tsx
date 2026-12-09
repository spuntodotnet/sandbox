import { type CtaLinkProps, SiteFooter, SiteHeader } from '@spunto/design-system/marketing'
import { Search } from 'lucide-react'
import type { ReactNode } from 'react'
import { CHROME, type Locale } from '../lib/home'
import { githubUrl } from '../lib/shared'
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

function Utilities({ locale }: { locale: Locale }) {
  return (
    <>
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

export function SiteFrame({ children, locale = 'en' }: { children: ReactNode; locale?: Locale }) {
  return (
    <div data-product="sandbox" className="flex flex-1 flex-col">
      <SiteHeader
        logo={
          <a href="/" className="text-surface-foreground">
            <Title />
          </a>
        }
        links={[
          { label: CHROME.docs[locale], href: '/docs' },
          { label: 'Spunto Cloud', href: 'https://spunto.net' },
        ]}
        utilities={<Utilities locale={locale} />}
        menuLabel={CHROME.menu[locale]}
        renderLink={link}
      />
      <main id="nd-home-layout" className="flex flex-1 flex-col">
        {children}
      </main>
      <SiteFooter
        logo={
          <a href="/" className="text-surface-foreground">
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
