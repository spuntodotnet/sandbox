// The diagrams of the docs (lib/diagram.ts): those of the snapshot read well in both layouts, say in words what they
// show, and are in the page served as SVG, with a title and a description.
import { describe, expect, it } from 'vitest'
import snapshot from '../content/docs.json'
import { get, site } from './built-site'
import { type Canvas, diagramText, draw, drawingIssues, NARROW, parseCanvas, WIDE, withDiagrams } from './diagram'

type Block = { type: string } & Partial<Canvas>
const pages = (snapshot.pages as unknown as { slug: string; blocks: Block[] }[]).flatMap((p) => p.blocks.filter((b) => b.type === 'canvas').map((b) => ({ slug: p.slug, canvas: b as Canvas })))
const decode = (s: string) => s.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')

describe('diagrams', () => {
  it('has those of the docs', () => {
    expect(pages.map((p) => p.slug).sort()).toEqual(['/', 'concepts/isolation', 'concepts/sandboxes', 'concepts/snapshots-and-forks', 'tracing'])
  })

  it.each(pages)('$slug: nothing overflows nor overlaps, on a computer and on a phone', ({ canvas }) => {
    for (const [layout, width] of [['wide', WIDE], ['narrow', NARROW]] as const) {
      const d = draw(canvas, layout)
      expect(drawingIssues(d), layout).toEqual([])
      expect(d.width, layout).toBeLessThanOrEqual(width + 2)
      expect(d.arrows, layout).toHaveLength(canvas.edges.length)
    }
  })

  it.each(pages)('$slug: drawn in the page, with a title and a description, and in words in its .md', ({ slug, canvas }) => {
    const path = slug === '/' ? 'docs' : `docs/${slug}`
    const html = site.get(`${path}.html`) ?? ''
    const { title, lines } = diagramText(canvas)
    const img = /<div role="img" aria-labelledby="([^"]+)" aria-describedby="([^"]+)">/.exec(html)
    expect(img, 'role="img"').not.toBeNull()
    expect(decode(html)).toContain(`id="${img![1]}"`)
    expect(decode(html)).toContain(`${lines.join('. ')}.`)
    const md = get(`/llms.mdx/${path}.md`)
    expect(md).toContain(`**Diagram: ${title}**`)
    for (const l of lines) expect(md).toContain(`- ${l}`)
    expect(md).not.toContain('"nodes"')
  })

  it('says a whiteboard in words', () => {
    const { title, lines } = diagramText({
      nodes: [
        { id: 't', kind: 'text', label: 'Two boxes', x: 0, y: -50 },
        { id: 'f', x: 0, y: 0, w: 400, h: 200 },
        { id: 'ft', kind: 'text', label: 'Host', x: 5, y: 5, w: 100, h: 20 },
        { id: 'a', label: 'API\n✓ HTTP\n✗ gRPC', x: 10, y: 60 },
        { id: 'b', label: 'Base', x: 500, y: 60 },
      ],
      edges: [{ from: 'a', to: 'b', label: 'reads' }, { from: 'b', to: 'a', arrow: false }],
    })
    expect(title).toBe('Two boxes')
    expect(lines).toEqual(['Host (holds API)', 'API: yes: HTTP; no: gRPC', 'Base', 'API → Base: reads', 'Base — API'])
  })

  it('lays out one without positions, one node under the other', () => {
    const d = draw({ nodes: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], edges: [{ from: 'a', to: 'b' }] }, 'wide')
    expect(d.boxes[1]!.y).toBeGreaterThan(d.boxes[0]!.y + d.boxes[0]!.h)
    expect(drawingIssues(d)).toEqual([])
  })

  it('leaves alone what is not a whiteboard, and hands the CMS block over as code with its words', () => {
    expect(parseCanvas('{ nope')).toBeNull()
    expect(parseCanvas('{}')).toBeNull()
    const [p] = withDiagrams([{ id: 'p', title: 'P', blocks: [{ id: '1', type: 'canvas', indent: 0, nodes: [{ id: 'a', label: 'A' }], edges: [] } as never, { id: '2', type: 'divider', indent: 0 }] }])
    expect(p!.blocks[0]).toMatchObject({ type: 'code', language: 'canvas', text: [{ text: 'Diagram. A' }] })
    expect(p!.blocks[1]!.type).toBe('divider')
  })
})
