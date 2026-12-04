import { ExternalLink, Moon, PanelLeft, Search, Sun } from 'lucide-react'
import type { ReactNode } from 'react'
import { type Page, tree } from '../lib/docs'
import { githubUrl } from '../lib/shared'
import { GitHubIcon, Title } from './icons'

// The docs' frame, as fumadocs' DocsLayout drew it: the sidebar on the left (from md), the page in the middle, its table
// of contents on the right (from xl); below md, a bar with the search and the menu, which opens the sidebar as a drawer
// (a `popover`: no JavaScript to open it). Rendered on the server for each page: the open page's link is marked here.
// The buttons are plain HTML, their behaviour delegated to components/interactions.tsx and components/search.tsx.

const iconButton =
  'inline-flex items-center justify-center rounded-md text-sm font-medium transition-colors duration-100 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring hover:bg-accent hover:text-accent-foreground'

const linkClass =
  'relative flex flex-row items-center gap-2 rounded-lg p-2 ps-2 text-start text-muted-foreground wrap-anywhere [&_svg]:size-4 [&_svg]:shrink-0 transition-colors hover:bg-accent/50 hover:text-accent-foreground/80 hover:transition-none data-[active=true]:bg-primary/10 data-[active=true]:text-primary data-[active=true]:hover:transition-colors'

function SidebarLinks({ current }: { current: string }) {
  return (
    <div className="flex flex-col gap-0.5">
      <a href="/docs" data-active={current.startsWith('/docs')} className={linkClass}>
        Docs
      </a>
      <a href="https://spunto.net" rel="noreferrer noopener" target="_blank" data-active="false" className={`${linkClass} mb-4`}>
        <ExternalLink />
        Spunto Cloud
      </a>
      {tree.map((item) =>
        item.type === 'separator' ? (
          <p key={item.title} className="inline-flex items-center gap-2 mb-1 px-2 mt-6 first:mt-0">
            {item.title}
          </p>
        ) : (
          <a
            key={item.page.url}
            href={item.page.url}
            data-active={item.page.url === current}
            aria-current={item.page.url === current ? 'page' : undefined}
            className={linkClass}
          >
            {item.page.title}
          </a>
        ),
      )}
    </div>
  )
}

function SidebarFooter() {
  return (
    <div className="flex flex-col p-4 pt-2">
      <div className="flex text-muted-foreground items-center border bg-secondary/50 p-0.5 pe-0 rounded-lg">
        <a href={githubUrl} rel="noreferrer noopener" target="_blank" aria-label="GitHub" className={`${iconButton} p-1.5 [&_svg]:size-4.5`}>
          <GitHubIcon />
        </a>
        <ThemeToggle className="ms-auto border-y-0 border-e-0 rounded-none" />
      </div>
    </div>
  )
}

/** Light and dark: the active one drawn by CSS alone (`.dark`), the click handled by components/interactions.tsx. */
export function ThemeToggle({ className = '' }: { className?: string }) {
  return (
    <button type="button" data-theme-toggle aria-label="Toggle Theme" className={`inline-flex items-center border p-1 overflow-hidden px-1 py-0 *:rounded-md ${className}`}>
      <Sun fill="currentColor" className="size-6.5 p-1.5 text-muted-foreground not-dark:bg-accent not-dark:text-accent-foreground" />
      <Moon fill="currentColor" className="size-6.5 p-1.5 text-muted-foreground dark:bg-accent dark:text-accent-foreground" />
    </button>
  )
}

export function SearchButton() {
  return (
    <button
      type="button"
      data-search
      className="inline-flex items-center gap-2 rounded-lg border bg-secondary/50 p-1.5 ps-2 text-sm text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground"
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
  )
}

export function DocsShell(props: { page: Page; toc: ReactNode; children: ReactNode }) {
  const hasToc = props.page.toc.length > 0
  return (
    <div id="nd-docs-layout" data-toc={hasToc || undefined} className="docs-layout">
      <a
        href="#nd-page"
        className="fixed top-2 start-2 z-50 rounded-lg border bg-secondary px-3 p-2 text-sm font-medium shadow-lg not-focus-visible:sr-only"
      >
        Skip to Content
      </a>

      {/* below md: the bar */}
      <header className="[grid-area:header] sticky top-0 z-30 flex items-center ps-4 pe-2.5 border-b backdrop-blur-sm bg-background/80 h-(--header-height) md:hidden">
        <a className="inline-flex items-center gap-2.5 font-semibold" href="/">
          <Title />
        </a>
        <div className="flex-1" />
        <button type="button" data-search aria-label="Open Search" className={`${iconButton} p-2 [&_svg]:size-4.5`}>
          <Search />
        </button>
        <button type="button" popoverTarget="nd-sidebar-mobile" aria-label="Open Sidebar" className={`${iconButton} p-2 [&_svg]:size-4.5`}>
          <PanelLeft />
        </button>
      </header>
      <aside
        id="nd-sidebar-mobile"
        popover="auto"
        className="fixed inset-y-0 start-auto end-0 m-0 h-dvh max-h-none w-[85%] max-w-[380px] flex-col border-s bg-background text-base text-foreground shadow-lg open:flex backdrop:bg-overlay backdrop:backdrop-blur-xs md:hidden"
      >
        <div className="flex items-center gap-1.5 p-4 pb-2 text-muted-foreground">
          <a href={githubUrl} rel="noreferrer noopener" target="_blank" aria-label="GitHub" className={`${iconButton} p-1.5 [&_svg]:size-5`}>
            <GitHubIcon />
          </a>
          <ThemeToggle className="ms-auto rounded-full *:rounded-full!" />
          <button type="button" popoverTarget="nd-sidebar-mobile" popoverTargetAction="hide" aria-label="Close Sidebar" className={`${iconButton} p-2 [&_svg]:size-4.5`}>
            <PanelLeft />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-4">
          <SidebarLinks current={props.page.url} />
        </div>
      </aside>

      {/* from md: the sidebar */}
      <div className="sidebar-column sticky top-0 z-20 [grid-area:sidebar] pointer-events-none *:pointer-events-auto h-dvh max-md:hidden">
        <aside id="nd-sidebar" className="absolute flex flex-col w-full inset-s-0 inset-y-0 items-end bg-card text-sm border-e *:w-[268px]">
          <div className="flex flex-col gap-3 p-4 pb-2">
            <div className="flex">
              <a className="inline-flex text-[0.9375rem] items-center gap-2.5 font-medium me-auto" href="/">
                <Title />
              </a>
              <button type="button" data-sidebar-toggle aria-label="Collapse Sidebar" className={`${iconButton} p-1.5 [&_svg]:size-4.5 mb-auto text-muted-foreground`}>
                <PanelLeft />
              </button>
            </div>
            <SearchButton />
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-4 scroll-container mask-[linear-gradient(to_bottom,transparent,white_12px,white_calc(100%-12px),transparent)]">
            <SidebarLinks current={props.page.url} />
          </div>
          <SidebarFooter />
        </aside>
      </div>
      {/* the sidebar folded: what brings it back */}
      <div className="sidebar-panel fixed flex top-4 start-4 shadow-lg rounded-xl p-0.5 border bg-muted text-muted-foreground z-10 max-md:hidden">
        <button type="button" data-sidebar-toggle aria-label="Open Sidebar" className={`${iconButton} p-1.5 [&_svg]:size-4.5 rounded-lg`}>
          <PanelLeft />
        </button>
        <button type="button" data-search aria-label="Open Search" className={`${iconButton} p-1.5 [&_svg]:size-4.5 rounded-lg`}>
          <Search />
        </button>
      </div>

      {props.toc}

      <main className="grid [grid-area:main] justify-items-center">{props.children}</main>
    </div>
  )
}
