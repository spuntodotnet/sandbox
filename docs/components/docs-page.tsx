import { type DocsComponents } from '@spunto/boiler/docs'
import { docsComponents } from '@spunto/design-system/boiler'
import type { ComponentProps } from 'react'
import { hrefOf } from '../lib/docs'
import { siteUrl } from '../lib/shared'
import { ChapterVideo } from './chapter-video'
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

/** The design system's page, with what search engines and shares read of it (components/open-graph.tsx). */
function Page(props: ComponentProps<typeof blocks.Page>) {
  const { page } = props.view
  return (
    <>
      {page && <OpenGraph path={hrefOf(page)} locale="en" image={SITE_IMAGE.en} />}
      <blocks.Page {...props} />
    </>
  )
}

export const components: Partial<DocsComponents> = { ...blocks, Page, Link, Bookmark }
