import { HomeEditionView } from '@spunto/brand-kit/home'
import { ChevronDown, Search } from 'lucide-react'
import type { ReactNode } from 'react'
import { HOME } from '../lib/home'
import { githubUrl, siteUrl } from '../lib/shared'
import { ThemeToggle } from './docs-shell'
import { GitHubIcon, Title } from './icons'

// The home's frame, as fumadocs' HomeLayout drew it: a bar with the links, the search and the theme; below lg its
// menu unfolds (a <details>). The home itself is ours (lib/home.ts), drawn by the brand kit's sections; its words and
// figures change there, and the build checks it (vite.config.ts).

const navLink = '[&_svg]:size-4 inline-flex items-center gap-1 p-2 text-muted-foreground transition-colors hover:text-accent-foreground'
const iconButton =
  'inline-flex items-center justify-center rounded-md text-sm font-medium transition-colors duration-100 hover:bg-accent hover:text-accent-foreground'

export function HomeLayout({ children }: { children: ReactNode }) {
  return (
    <main id="nd-home-layout" className="flex flex-1 flex-col">
      <header id="nd-nav" className="sticky h-14 top-0 z-40">
        <nav className="backdrop-blur-lg border-b bg-background/80">
          <div className="flex h-14 w-full mx-auto max-w-[1400px] items-center px-4">
            <a className="inline-flex items-center gap-2.5 font-semibold" href="/">
              <Title />
            </a>
            <ul className="flex flex-row items-center gap-2 px-6 max-sm:hidden">
              <li className="list-none text-sm">
                <a className={navLink} href="/docs">
                  Docs
                </a>
              </li>
              <li className="list-none text-sm">
                <a className={navLink} href="https://spunto.net" rel="noreferrer noopener" target="_blank">
                  Spunto Cloud
                </a>
              </li>
            </ul>
            <div className="flex flex-row items-center justify-end gap-1.5 flex-1 max-lg:hidden">
              <button
                type="button"
                data-search
                className="inline-flex items-center gap-2 border bg-secondary/50 p-1.5 text-sm text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground w-full rounded-full ps-2.5 max-w-[240px]"
              >
                <Search className="size-4" />
                Search
                <div className="ms-auto inline-flex gap-0.5">
                  <kbd className="rounded-md border bg-background px-1.5" data-mod-key>
                    Ctrl
                  </kbd>
                  <kbd className="rounded-md border bg-background px-1.5">K</kbd>
                </div>
              </button>
              <ThemeToggle className="rounded-full *:rounded-full!" />
              <a href={githubUrl} rel="noreferrer noopener" target="_blank" aria-label="GitHub" className={`${iconButton} p-1.5 [&_svg]:size-5`}>
                <GitHubIcon />
              </a>
            </div>
            <div className="flex flex-row items-center ms-auto -me-1.5 lg:hidden">
              <button type="button" data-search aria-label="Open Search" className={`${iconButton} p-2 [&_svg]:size-4.5`}>
                <Search />
              </button>
              <details data-dismissable className="group/menu">
                <summary aria-label="Toggle Menu" className={`${iconButton} p-1.5 [&_svg]:size-5 list-none [&::-webkit-details-marker]:hidden cursor-pointer`}>
                  <ChevronDown className="transition-transform group-open/menu:rotate-180" />
                </summary>
                <div className="absolute inset-x-0 top-14 border-b bg-background/95 backdrop-blur-lg px-4 py-4 flex flex-col gap-1">
                  <a className={navLink} href="/docs">
                    Docs
                  </a>
                  <a className={navLink} href="https://spunto.net" rel="noreferrer noopener" target="_blank">
                    Spunto Cloud
                  </a>
                  <div className="flex items-center gap-1.5 pt-2 border-t mt-2">
                    <a href={githubUrl} rel="noreferrer noopener" target="_blank" aria-label="GitHub" className={`${iconButton} p-1.5 [&_svg]:size-5`}>
                      <GitHubIcon />
                    </a>
                    <ThemeToggle className="ms-auto rounded-full *:rounded-full!" />
                  </div>
                </div>
              </details>
            </div>
          </div>
        </nav>
      </header>
      {children}
    </main>
  )
}

export function HomePage() {
  return (
    <HomeLayout>
      <link rel="canonical" href={`${siteUrl}/`} />
      <meta property="og:url" content={`${siteUrl}/`} />
      {/* English only, its links as they are (/docs… on this site): the kit's defaults. */}
      <HomeEditionView edition={HOME} locale="en" />
    </HomeLayout>
  )
}
