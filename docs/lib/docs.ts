// The docs: content/docs/**/*.mdx, compiled by MDX at build time (highlighted, their table of contents extracted:
// lib/mdx-plugins.ts), ordered by the meta.json files as fumadocs read them — `---Section---` a heading of the
// sidebar, `...folder` a folder's pages in its place — and their markdown for the search, llms.txt and each .md.
import type { ComponentType } from 'react'
import sources from 'virtual:docs-sources'
import type { TocEntry } from './mdx-plugins'

type Frontmatter = { title: string; description: string }
type MdxModule = { default: ComponentType<{ components?: Record<string, unknown> }>; frontmatter: Frontmatter; toc: TocEntry[] }
type Meta = { title?: string; pages: string[] }

const modules = import.meta.glob<MdxModule>('../content/docs/**/*.mdx', { eager: true })
const metas = import.meta.glob<Meta>('../content/docs/**/meta.json', { eager: true, import: 'default' })

export type Page = Frontmatter & {
  /** `quickstart`, `concepts/sandboxes`, `index` */
  path: string
  /** its address: /docs, /docs/quickstart */
  url: string
  Content: MdxModule['default']
  toc: TocEntry[]
  /** the markdown, without its frontmatter */
  markdown: string
}

const byPath = new Map<string, Page>(
  Object.entries(modules).map(([file, mod]) => {
    const path = file.slice('../content/docs/'.length, -'.mdx'.length)
    const slug = path.replace(/(^|\/)index$/, '')
    const markdown = sources[path]!.replace(/^---\n[\s\S]*?\n---\n/, '').trim()
    return [path, { ...mod.frontmatter, path, url: slug ? `/docs/${slug}` : '/docs', Content: mod.default, toc: mod.toc, markdown }]
  }),
)

export type TreeItem = { type: 'separator'; title: string } | { type: 'page'; page: Page }

function folder(dir: string): TreeItem[] {
  const meta = metas[`../content/docs/${dir ? `${dir}/` : ''}meta.json`]
  if (!meta) throw new Error(`content/docs/${dir}: no meta.json`)
  return meta.pages.flatMap((entry): TreeItem[] => {
    const separator = /^---(.+)---$/.exec(entry)
    if (separator) return [{ type: 'separator', title: separator[1]! }]
    if (entry.startsWith('...')) return folder(`${dir ? `${dir}/` : ''}${entry.slice(3)}`)
    const page = byPath.get(`${dir ? `${dir}/` : ''}${entry}`)
    if (!page) throw new Error(`content/docs/${dir}/meta.json: no page ${entry}`)
    return [{ type: 'page', page }]
  })
}

/** The sidebar, in order. */
export const tree = folder('')

/** Every page, in the sidebar's order: previous and next follow it. */
export const pages = tree.flatMap((item) => (item.type === 'page' ? [item.page] : []))

for (const page of byPath.values())
  if (!pages.includes(page)) throw new Error(`content/docs/${page.path}.mdx: in no meta.json, so in no sidebar`)

export const pageByUrl = new Map(pages.map((p) => [p.url, p]))

export function neighbours(page: Page) {
  const i = pages.indexOf(page)
  return { previous: pages[i - 1], next: pages[i + 1] }
}

/** The page's markdown as an LLM reads it (/llms.mdx/docs/….md, /llms-full.txt). */
export const pageMarkdown = (page: Page) => `# ${page.title} (${page.url})\n\n${page.markdown}\n`

/** /llms.txt: every page, by section, with a link to its markdown. */
export function llmsIndex(title: string) {
  const lines = [`# ${title}`, '']
  for (const item of tree) {
    if (item.type === 'separator') lines.push('', `- **${item.title}**`)
    else lines.push(`- [${item.page.title}](/llms.mdx${item.page.url}.md): ${item.page.description}`)
  }
  return `${lines.join('\n').trim()}\n`
}

export type SearchEntry = {
  /** the page, or a heading of it (`#id`) */
  url: string
  title: string
  /** the page's title, for a heading */
  page?: string
  /** the text under it, for matching (and an excerpt) */
  text: string
}

const plain = (markdown: string) =>
  markdown
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[#*`|>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

/** /api/search: each page and each of its headings, with its text — fetched by the search box at the first keystroke. */
export function searchIndex(): SearchEntry[] {
  return pages.flatMap((page) => {
    // the markdown cut at its headings, in the order of the table of contents (both are the h2, h3, h4)
    const parts = page.markdown.split(/^#{2,4} .*$/m)
    return [
      { url: page.url, title: page.title, text: plain(`${page.description} ${parts[0]}`) },
      ...page.toc.map((h, i) => ({ url: `${page.url}#${h.id}`, title: h.title, page: page.title, text: plain(parts[i + 1] ?? '') })),
    ]
  })
}
