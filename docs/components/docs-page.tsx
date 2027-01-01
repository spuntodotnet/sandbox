import { type DocNode, docSections, type DocsComponents } from '@spunto/boiler/docs'
import { docsComponents } from '@spunto/design-system/boiler'
import { DocsLayout, DocsNav, DocsPageHeader, DocsPager, DocsProse, DocsToc } from '@spunto/design-system/docs'
import type { ComponentProps } from 'react'
import { DOCS_BASE, hrefOf } from '../lib/docs'
import { referencePages } from '../lib/openapi'
import { siteUrl } from '../lib/shared'
import { parseCanvas } from '../lib/diagram'
import { ChapterVideo } from './chapter-video'
import { Diagram } from './diagram'
import { DocsSearch } from './docs-search'
import { OpenGraph, SITE_IMAGE } from './open-graph'

// The docs (`docsRoutes()` in app.tsx) drawn by the design system: its blocks (`docsComponents()`: snippets coloured on
// the server with a copy button, the sidebar's tree, ⌘K search, the table of contents, previous and next), with two
// things of the site's own over them: a page says what a share of its link shows (the site's picture), and the
// video chapters.
const blocks = docsComponents({ lang: 'en' })

/** A link of a page: an address of this site is followed here (the CMS takes whole addresses only), the others open in a tab. */
function Link({ href, page, children }: ComponentProps<typeof blocks.Link>) {
  const local = href.startsWith(`${siteUrl}/`) ? href.slice(siteUrl.length) : href
  return page || local.startsWith('/') || local.startsWith('#') ? (
    <a href={local} className="font-medium text-primary hover:underline">
      {children}
    </a>
  ) : (
    <blocks.Link href={href}>{children}</blocks.Link>
  )
}

/** « From zero »'s chapters are `embed` blocks of the CMS pointing at an MP4 of this site (public/videos/from-zero). */
function Bookmark({ href, title }: { href: string; title: string }) {
  const video = /^(?:https:\/\/sandbox\.spunto\.net)?\/videos\/from-zero\/([a-z0-9-]+)\.mp4$/.exec(href)
  return video ? <ChapterVideo id={video[1]!} title={title} /> : <blocks.Bookmark href={href} title={title} />
}

/** A whiteboard of the CMS (lib/diagram.ts) is a code block in the language `canvas`: drawn, the others as snippets. */
function Code({ code, language }: { code: string; language?: string }) {
  const canvas = language === 'canvas' && parseCanvas(code)
  return canvas ? <Diagram canvas={canvas} /> : <blocks.Code code={code} language={language} />
}

const SEARCH = { search: 'Search', placeholder: 'Search a page, a word…', empty: 'Nothing found.', results: 'Pages' }

/** The CMS's page the API reference is under, « REST API »; none when the tree has no page at /docs/api. */
export const referenceParent = (tree: DocNode[]) => tree.find((n) => n.slug === 'api')

/** The tree in the sections the CMS gives the pages (Get started, Concepts…): the design system's page folds it into one.
    The API reference (lib/openapi.ts) goes under « REST API ». `current`: the address being read. */
export function Navigation({ tree, current }: { tree: DocNode[]; current?: string }) {
  type Item = ComponentProps<typeof DocsNav>['sections'][number]['items'][number]
  const reference: Item[] = referencePages.map((p) => ({ label: p.title, href: p.path, active: p.path === current }))
  const parent = referenceParent(tree)
  const item = (n: DocNode): Item => ({
    label: n.title,
    href: hrefOf(n),
    active: hrefOf(n) === current,
    items: [...n.children.map(item), ...(n === parent ? reference : [])],
  })
  const sections = [
    ...docSections(tree).map((s) => ({ title: s.title ?? undefined, items: s.nodes.map(item) })),
    ...(parent ? [] : [{ title: 'API', items: reference }]),
  ]
  return <DocsNav label="Documentation" collapsible={false} counts={false} top={<DocsSearch base={DOCS_BASE} labels={SEARCH} />} sections={sections} />
}

/** The page: the design system's frame, with the sections in the sidebar, and what search engines and shares read of it
    (components/open-graph.tsx). */
function Page({ view, body }: ComponentProps<DocsComponents['Page']>) {
  const { page, docs } = view
  const link = (n: DocNode | null) => n && { label: n.title, href: hrefOf(n), kicker: docs.tree.find(function holds(t: DocNode): boolean { return t.id === n.id || t.children.some(holds) })?.section ?? undefined }
  const toc = view.headings.filter((h) => h.level <= 3).map((h) => ({ id: h.anchor, text: h.text, level: h.level }))
  return (
    <DocsLayout drawerLabel={page?.title ?? 'Documentation'} nav={<Navigation tree={docs.tree} current={page ? hrefOf(page) : undefined} />} toc={toc.length > 1 ? <DocsToc headings={toc} label="On this page" /> : undefined}>
      {page && <OpenGraph path={hrefOf(page)} locale="en" image={SITE_IMAGE.en} />}
      <article>
        {page ? (
          <>
            <DocsPageHeader
              kicker={view.breadcrumbs.length ? undefined : (docs.tree.find((t) => t.id === page.id)?.section ?? page.section ?? undefined)}
              title={page.title}
              lead={page.description ?? undefined}
              breadcrumbs={view.breadcrumbs.map((n) => ({ label: n.title, href: hrefOf(n) }))}
            />
            <DocsProse>{body}</DocsProse>
            <DocsPager prev={link(view.prev)} next={page.slug === 'api' ? { label: referencePages[0]!.title, href: referencePages[0]!.path } : link(view.next)} labels={{ previous: 'Previous', next: 'Next' }} />
          </>
        ) : (
          <div className="rounded-xl border border-dashed border-border px-6 py-12 text-center">
            <h1 className="font-display text-2xl tracking-tight text-foreground">Page not found</h1>
            <p className="mt-2 text-sm text-muted-foreground">It may have been unpublished or renamed. The pages of the docs are on the left.</p>
          </div>
        )}
      </article>
    </DocsLayout>
  )
}

export const components: Partial<DocsComponents> = { ...blocks, Page, Link, Bookmark, Code }
