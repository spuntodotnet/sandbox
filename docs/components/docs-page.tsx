import { ChevronDown, ChevronLeft, ChevronRight, Copy, ExternalLink, Text } from 'lucide-react'
import { type Page, neighbours } from '../lib/docs'
import { gitConfig, pageImageUrl, siteUrl } from '../lib/shared'
import { DocsShell } from './docs-shell'
import { AnthropicIcon, CursorIcon, GitHubIcon, OpenAIIcon } from './icons'
import { mdxComponents } from './mdx'
import { Toc } from './toc'

const secondaryButton =
  'inline-flex items-center justify-center rounded-md font-medium transition-colors duration-100 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring border bg-secondary text-secondary-foreground hover:bg-accent hover:text-accent-foreground px-2 py-1.5 text-xs gap-2'

/** « Open »: the page elsewhere — its source, its markdown, an assistant asked about it. A <details>: no JavaScript. */
function OpenMenu({ page, markdownUrl }: { page: Page; markdownUrl: string }) {
  const q = `Read ${siteUrl}${page.url}, I want to ask questions about it.`
  const items = [
    { title: 'Open in GitHub', href: `https://github.com/${gitConfig.user}/${gitConfig.repo}/blob/${gitConfig.branch}/docs/content/docs/${page.path}.mdx`, icon: <GitHubIcon /> },
    { title: 'View as Markdown', href: markdownUrl, icon: <Text /> },
    { title: 'Open in ChatGPT', href: `https://chatgpt.com/?${new URLSearchParams({ prompt: q, hints: 'search' })}`, icon: <OpenAIIcon /> },
    { title: 'Open in Claude', href: `https://claude.ai/new?${new URLSearchParams({ q })}`, icon: <AnthropicIcon /> },
    { title: 'Open in Cursor', href: `https://cursor.com/link/prompt?${new URLSearchParams({ text: q })}`, icon: <CursorIcon /> },
  ]
  return (
    <details data-dismissable className="relative group/open">
      <summary className={`${secondaryButton} list-none [&::-webkit-details-marker]:hidden cursor-pointer group-open/open:bg-accent group-open/open:text-accent-foreground`}>
        Open
        <ChevronDown className="size-3.5 text-muted-foreground" />
      </summary>
      <div className="absolute start-0 top-full z-50 mt-2 flex w-60 flex-col rounded-xl border bg-popover p-2 text-sm text-popover-foreground shadow-lg">
        {items.map((item) => (
          <a
            key={item.title}
            href={item.href}
            rel="noreferrer noopener"
            target="_blank"
            className="text-sm p-2 rounded-lg inline-flex items-center gap-2 hover:text-accent-foreground hover:bg-accent [&_svg]:size-4"
          >
            {item.icon}
            {item.title}
            <ExternalLink className="text-muted-foreground size-3.5! ms-auto" />
          </a>
        ))}
      </div>
    </details>
  )
}

function Footer({ page }: { page: Page }) {
  const { previous, next } = neighbours(page)
  const card = 'flex flex-col gap-2 rounded-lg border p-4 text-sm transition-colors hover:bg-accent/80 hover:text-accent-foreground @max-lg:col-span-full'
  return (
    <div className="@container grid gap-4 grid-cols-2">
      {previous ? (
        <a href={previous.url} className={card}>
          <div className="inline-flex items-center gap-1.5 font-medium">
            <ChevronLeft className="-mx-1 size-4 shrink-0" />
            <p>{previous.title}</p>
          </div>
          <p className="text-muted-foreground">{previous.description}</p>
        </a>
      ) : (
        <div />
      )}
      {next && (
        <a href={next.url} className={`${card} text-end`}>
          <div className="inline-flex items-center gap-1.5 font-medium flex-row-reverse">
            <ChevronRight className="-mx-1 size-4 shrink-0" />
            <p>{next.title}</p>
          </div>
          <p className="text-muted-foreground">{next.description}</p>
        </a>
      )}
    </div>
  )
}

export function DocsPage({ page }: { page: Page }) {
  const markdownUrl = `/llms.mdx${page.url}.md`
  const image = `${siteUrl}${pageImageUrl(page.url)}`
  return (
    <DocsShell page={page} toc={<Toc toc={page.toc} />}>
      {/* hoisted into <head> by React */}
      <link rel="canonical" href={`${siteUrl}${page.url}`} />
      <meta property="og:url" content={`${siteUrl}${page.url}`} />
      <meta property="og:image" content={image} />
      <meta name="twitter:image" content={image} />
      <article
        id="nd-page"
        className="flex flex-col min-w-0 w-full max-w-[900px] px-4 py-6 gap-4 md:px-6 md:pt-8 xl:px-8 xl:pt-14 md:in-data-sidebar-collapsed:pt-16 xl:in-data-sidebar-collapsed:pt-14"
      >
        <h1 className="text-[1.75em] font-semibold">{page.title}</h1>
        <p className="text-lg text-muted-foreground mb-0">{page.description}</p>
        <div className="flex flex-row gap-2 items-center border-b pb-6">
          <button type="button" data-copy-markdown={markdownUrl} aria-live="polite" className={`${secondaryButton} [&_svg]:size-3.5 [&_svg]:text-muted-foreground`}>
            <Copy />
            <span data-label>Copy Markdown</span>
          </button>
          <OpenMenu page={page} markdownUrl={markdownUrl} />
        </div>
        <div className="prose flex-1">
          <page.Content components={mdxComponents} />
        </div>
        <Footer page={page} />
      </article>
    </DocsShell>
  )
}
