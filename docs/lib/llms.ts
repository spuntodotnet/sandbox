// The docs as markdown, for llms.txt, llms-full.txt (https://llmstxt.org) and each page's .md: a page's blocks written back
// as the markdown they come from, their links absolute on the site.
import type { DocBlock, DocPage, DocSnapshot, DocSpan } from '@spunto/boiler/docs'
import { diagramText, parseCanvas } from './diagram'
import { siteUrl as ORIGIN } from './shared'
import { hrefOf } from './docs'

function inline(spans: DocSpan[] = [], docs: DocSnapshot): string {
  return spans
    .map((s) => {
      let t = s.code ? `\`${s.text}\`` : s.text
      if (s.bold) t = `**${t}**`
      if (s.italic) t = `*${t}*`
      if (s.strike) t = `~~${t}~~`
      const mentioned = s.mention ? docs.slugs.get(s.mention) : undefined
      const href = mentioned !== undefined ? ORIGIN + hrefOf({ slug: mentioned }) : s.link
      return href ? `[${t}](${href})` : t
    })
    .join('')
}

function block(b: DocBlock, docs: DocSnapshot, number: number): string {
  const pad = '  '.repeat(b.indent)
  switch (b.type) {
    case 'heading':
      // under the page's title (#): ## and ###
      return `${'#'.repeat(Math.max(2, Math.min(b.level ?? 2, 3)))} ${inline(b.text, docs)}`
    case 'code': {
      // a diagram: what it shows, in words
      const canvas = b.language === 'canvas' && parseCanvas(b.code ?? '')
      if (canvas) {
        const { title, lines } = diagramText(canvas)
        return [`${pad}**Diagram: ${title}**`, '', ...lines.map((l) => `${pad}- ${l}`)].join('\n')
      }
      return `${pad}\`\`\`${b.language ?? ''}\n${(b.code ?? '').replace(/^/gm, pad)}\n${pad}\`\`\``
    }
    case 'bulleted':
      return `${pad}- ${inline(b.text, docs)}`
    case 'numbered':
      return `${pad}${number}. ${inline(b.text, docs)}`
    case 'todo':
      return `${pad}- [${b.checked ? 'x' : ' '}] ${inline(b.text, docs)}`
    case 'quote':
      return `> ${inline(b.text, docs)}`
    case 'divider':
      return '---'
    case 'table': {
      const rows = (b.rows ?? []).map((r) => `| ${r.map((c) => inline(c, docs).replaceAll('|', '\\|')).join(' | ')} |`)
      const separator = `|${'---|'.repeat(b.rows?.[0]?.length ?? 0)}`
      // no header row: an empty one, a markdown table always has one
      return b.headerRow ? [rows[0], separator, ...rows.slice(1)].join('\n') : [`|${' |'.repeat(b.rows?.[0]?.length ?? 0)}`, separator, ...rows].join('\n')
    }
    case 'bookmark':
    case 'embed':
      return b.url ? `[${b.title || b.url}](${b.url})` : ''
    default:
      return `${pad}${inline(b.text, docs)}`
  }
}

/** A page's body as markdown. */
export function markdownOf(page: DocPage, docs: DocSnapshot): string {
  const out: string[] = []
  let number = 0
  let previous: DocBlock | undefined
  const list = (t?: string) => t === 'bulleted' || t === 'numbered' || t === 'todo'
  for (const b of page.blocks) {
    number = b.type === 'numbered' ? (previous?.type === 'numbered' && previous.indent === b.indent ? number + 1 : 1) : number
    // the items of a list, and what is under them, with no blank line between
    out.push((previous && (list(previous.type) || previous.indent > 0) && (list(b.type) || b.indent > 0) ? '\n' : '\n\n') + block(b, docs, number))
    previous = b
  }
  return out.join('').trim()
}
