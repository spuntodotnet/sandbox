// The diagrams of the docs: a whiteboard of Spunto CMS (the `canvas` block, `{ nodes, edges }`, edited by hand there or
// written as JSON), drawn here on the server as SVG (components/diagram.tsx). This module is the part without React: the
// block read, what it says as text (llms.txt, the .md, the search, screen readers), its two layouts and its arrows.
//
// What the site reads in a whiteboard, beyond the CMS's format (docs/canvas.md of the CMS):
//  - the first `text` node that nothing links and no box holds is the diagram's title;
//  - a label's first line is the node's name, the next ones its details; « ✓ » and « ✗ » at the start of a line are coloured;
//  - a box with other nodes inside its borders is a frame, and the `text` node in it its title;
//  - an `ellipse` is a pill (where things start or end); a colour is a token of the design system (`TONES`);
//  - positions are the computer's layout, fitted to WIDE. On a phone the nodes go one under the other, in the order of
//    `nodes`, unless they fit as they are.
import type { DocBlock, SourcePage } from '@spunto/boiler/docs'

export type Node = { id: string; kind?: string; x?: number; y?: number; w?: number; h?: number; label?: string; color?: string }
export type Edge = { id?: string; from: string; to: string; label?: string; style?: string; arrow?: boolean }
export type Canvas = { nodes: Node[]; edges: Edge[] }
export type Rect = { x: number; y: number; w: number; h: number }
export type Line = { text: string; mono: boolean; role: 'title' | 'detail'; mark?: '✓' | '✗' }
export type Box = Rect & { id: string; shape: 'box' | 'pill' | 'frame' | 'text'; tone: string; lines: Line[]; inline: boolean }
export type Arrow = { d: string; dashed: boolean; head: boolean; label?: { text: string; x: number; y: number; anchor: 'start' | 'middle' | 'end' } }
export type Drawing = { width: number; height: number; boxes: Box[]; arrows: Arrow[] }

/** The two widths drawn: a docs column on a computer, and a phone of 375 px less its margins. */
export const WIDE = 704
export const NARROW = 300

const DEFAULTS: Record<string, { w: number; h: number }> = { box: { w: 160, h: 56 }, ellipse: { w: 160, h: 72 }, diamond: { w: 140, h: 100 }, note: { w: 180, h: 110 }, text: { w: 160, h: 40 }, card: { w: 220, h: 56 } }
const sizeOf = (n: Node) => ({ w: n.w ?? DEFAULTS[n.kind ?? 'box']?.w ?? 160, h: n.h ?? DEFAULTS[n.kind ?? 'box']?.h ?? 56 })

/** The code of a `canvas` block; null when it is not one. */
export function parseCanvas(code: string): Canvas | null {
  try {
    const { nodes, edges = [] } = JSON.parse(code) as Canvas
    const ids = new Set(nodes.map((n) => n.id))
    return nodes.length && nodes.every((n) => typeof n.id === 'string') ? { nodes, edges: edges.filter((e) => ids.has(e.from) && ids.has(e.to) && e.from !== e.to) } : null
  } catch {
    return null
  }
}

// ── What holds what ─────────────────────────────────────────────────────────────────────────────────────────────

type Tree = { nodes: Map<string, Node>; parent: Map<string, string>; children: (id?: string) => Node[]; title?: Node; placed: boolean }

function treeOf({ nodes, edges }: Canvas): Tree {
  const placed = nodes.every((n) => typeof n.x === 'number' && typeof n.y === 'number')
  const inside = (a: Node, b: Node) => {
    const [s, t] = [sizeOf(a), sizeOf(b)]
    return a.x! >= b.x! && a.y! >= b.y! && a.x! + s.w <= b.x! + t.w && a.y! + s.h <= b.y! + t.h
  }
  const area = (n: Node) => sizeOf(n).w * sizeOf(n).h
  const parent = new Map<string, string>()
  if (placed)
    for (const n of nodes) {
      const holders = nodes.filter((b) => b !== n && (b.kind ?? 'box') === 'box' && area(b) > area(n) && inside(n, b)).sort((a, b) => area(a) - area(b))
      if (holders[0]) parent.set(n.id, holders[0].id)
    }
  const linked = new Set(edges.flatMap((e) => [e.from, e.to]))
  const title = nodes.find((n) => n.kind === 'text' && !linked.has(n.id) && !parent.has(n.id))
  return { nodes: new Map(nodes.map((n) => [n.id, n])), parent, title, placed, children: (id) => nodes.filter((n) => n !== title && parent.get(n.id) === id) }
}

const titleIn = (tree: Tree, id: string) => tree.children(id).find((n) => n.kind === 'text')
const linesOf = (label = '') => label.split('\n').map((l) => l.trim()).filter(Boolean)

/** A node's name in a sentence: its first line, a frame's title. */
function nameOf(tree: Tree, id: string): string {
  return linesOf(tree.nodes.get(id)?.label)[0] ?? linesOf(titleIn(tree, id)?.label)[0] ?? id
}

/** The title, and the whole diagram in words: every node with its details, what holds what, every arrow. */
export function diagramText(canvas: Canvas): { title: string; lines: string[] } {
  const tree = treeOf(canvas)
  const say = (n: Node): string[] => {
    const held = tree.children(n.id)
    const head = titleIn(tree, n.id)
    const details = [...linesOf(n.label).slice(1), ...linesOf(head?.label).slice(1)].map((d) => d.replace(/^✓\s*/, 'yes: ').replace(/^✗\s*/, 'no: '))
    const inner = held.filter((c) => c !== head)
    return [`${nameOf(tree, n.id)}${inner.length ? ` (holds ${inner.map((c) => nameOf(tree, c.id)).join(', ')})` : ''}${details.length ? `: ${details.join('; ')}` : ''}`, ...inner.flatMap(say)]
  }
  const branch = (e: Edge) => e.arrow === false && tree.parent.has(e.from) && isTree(canvas, tree, tree.children(tree.parent.get(e.from)))
  return {
    title: linesOf(tree.title?.label).join(' ') || 'Diagram',
    lines: [...tree.children().flatMap(say), ...canvas.edges.map((e) => branch(e) ? `${nameOf(tree, e.to)} is under ${nameOf(tree, e.from)}` : `${nameOf(tree, e.from)} ${e.arrow === false ? '—' : '→'} ${nameOf(tree, e.to)}${e.label ? `: ${e.label}` : ''}`)],
  }
}

/** The CMS gives a whiteboard as a block of its own, which Boiler does not know: handed over as a code block in the
    language `canvas` (components/docs-page.tsx draws it), its words as its text, for the search. */
export function withDiagrams(pages: SourcePage[]): SourcePage[] {
  const block = (b: DocBlock): DocBlock => {
    if (b.type !== 'canvas') return b
    const { nodes, edges, ...rest } = b as DocBlock & Partial<Canvas>
    const canvas = { nodes: nodes ?? [], edges: edges ?? [] }
    const { title, lines } = diagramText(canvas)
    return { ...rest, type: 'code', language: 'canvas', code: JSON.stringify(canvas), text: [{ text: [title, ...lines].join('. ') }] }
  }
  return pages.map((p) => ({ ...p, blocks: p.blocks.map(block), ...(p.children && { children: withDiagrams(p.children) }) }))
}

// ── Words ───────────────────────────────────────────────────────────────────────────────────────────────────────

export const TITLE = 13.5
export const DETAIL = 12.5
export const MONO = 12
export const LINE = 18
const PAD = 12

/** An address, a command's name, a span: one word with a sign in it. */
const isCode = (s: string) => /^[\w@./:-]+$/.test(s) && /[\w/][./@_:-]\w|^@|^-/.test(s)

/** A width, without a browser: JetBrains Mono is 0.6 em a character, Geist is estimated a little wide. */
export function widthOf(text: string, l: Pick<Line, 'mono' | 'role'>): number {
  if (l.mono) return text.length * MONO * 0.6
  const em = [...text].reduce((n, c) => n + (/[iljtfrI.,:;'|! ]/.test(c) ? 0.31 : /[mwMW—✓✗→]/.test(c) ? 0.88 : /[A-Z]/.test(c) ? 0.68 : 0.565), 0)
  return em * (l.role === 'title' ? TITLE * 1.03 : DETAIL)
}

function wrap(label: string | undefined, width: number, code = true): Line[] {
  return linesOf(label).flatMap((raw, i) => {
    const role = i ? ('detail' as const) : ('title' as const)
    const mark = /^[✓✗]/.exec(raw)?.[0] as Line['mark']
    const text = mark ? raw.slice(1).trim() : raw
    const mono = code && isCode(text)
    const room = width - 2 * PAD - (mark ? 16 : 0)
    const out: string[] = []
    for (const word of text.split(/\s+/)) {
      const last = out[out.length - 1]
      if (last !== undefined && widthOf(`${last} ${word}`, { mono, role }) <= room) out[out.length - 1] = `${last} ${word}`
      else out.push(word)
    }
    return out.map((t, k): Line => ({ text: t, mono, role, ...(mark && { mark: k ? undefined : mark }) })).map((l) => (mark && !l.mark ? { ...l, text: `\u2003${l.text}` } : l))
  })
}

const heightFor = (lines: Line[]) => lines.length * LINE + 2 * PAD - 4

// ── Layouts ─────────────────────────────────────────────────────────────────────────────────────────────────────

type Placed = Map<string, Rect>
const GAP = 44
const HEAD = 34
const LANE = 20

const bounds = (rects: Rect[]): Rect => {
  const x = Math.min(...rects.map((r) => r.x))
  const y = Math.min(...rects.map((r) => r.y))
  return { x, y, w: Math.max(...rects.map((r) => r.x + r.w)) - x, h: Math.max(...rects.map((r) => r.y + r.h)) - y }
}

/** As placed in the CMS, its width brought to `width` at most; heights follow the same scale, the letters do not. */
function asDrawn(canvas: Canvas, tree: Tree, ids: Node[], scale: number): Placed {
  const all = (n: Node): Node[] => [n, ...tree.children(n.id).flatMap(all)]
  return new Map(ids.flatMap(all).map((n) => [n.id, { x: n.x! * scale, y: n.y! * scale, w: sizeOf(n).w * scale, h: sizeOf(n).h * scale }]))
}

const isTree = (canvas: Canvas, tree: Tree, ids: Node[]) => {
  const inner = new Set(ids.filter((n) => n.kind !== 'text').map((n) => n.id))
  const own = canvas.edges.filter((e) => inner.has(e.from) && inner.has(e.to))
  return own.length > 1 && own.every((e) => e.arrow === false)
}

/** One under the other in `width`, each holder its own column; room kept on the sides for the arrows that jump over a node. */
function column(canvas: Canvas, tree: Tree, ids: Node[], width: number, scale: number): { rects: Placed; h: number } {
  const out: Placed = new Map()
  const nodes = ids.filter((n) => n.kind !== 'text')
  const at = (id: string): number => {
    for (let k: string | undefined = id; k; k = tree.parent.get(k)) {
      const i = nodes.findIndex((n) => n.id === k)
      if (i >= 0) return i
    }
    return -1
  }
  const spans = canvas.edges.map((e) => [at(e.from), at(e.to)] as const).filter(([a, b]) => a >= 0 && b >= 0 && a !== b)
  // into or out of a tree of spans: what is around it is in the way, it goes by the side too
  const inTree = (id: string) => tree.parent.has(id) && isTree(canvas, tree, tree.children(tree.parent.get(id)))
  const linked = (i: number) => spans.some(([a, b]) => Math.min(a, b) <= i && Math.max(a, b) > i)
  const jumps = canvas.edges.filter((e) => at(e.from) >= 0 && at(e.to) >= 0 && (Math.abs(at(e.from) - at(e.to)) > 1 || (at(e.from) !== at(e.to) && inTree(e.from)))).length
  const right = Math.min(jumps, 2) * LANE
  const left = jumps > 2 ? (jumps - 2) * LANE : 0
  let y = 0
  nodes.forEach((n, i) => {
    const w = width - left - right
    const held = tree.children(n.id)
    if (held.length) {
      const inner = held.filter((c) => c.kind !== 'text')
      const box = bounds(inner.map((c) => ({ x: c.x! * scale, y: c.y! * scale, w: sizeOf(c).w * scale, h: sizeOf(c).h * scale })))
      const room = w - 24
      const head = titleIn(tree, n.id) ? HEAD : 12
      const keep = isTree(canvas, tree, held)
      const sub = keep ? asDrawn(canvas, tree, inner, scale) : column(canvas, tree, held, room, scale).rects
      const b = bounds([...sub.values()])
      const grow = keep ? Math.min(1, room / b.w) : 1
      for (const [id, r] of sub) out.set(id, { x: left + 12 + (r.x - b.x) * grow, y: y + head + r.y - b.y, w: Math.min(r.w, room - (r.x - b.x) * grow), h: r.h })
      const t = titleIn(tree, n.id)
      if (t) out.set(t.id, { x: left + 2, y: y + 6, w: w - 4, h: 24 })
      out.set(n.id, { x: left, y, w, h: head + b.h + 12 })
    } else out.set(n.id, { x: left, y, w, h: heightFor(wrap(n.label, w)) })
    y += out.get(n.id)!.h + (linked(i) ? GAP : 12)
  })
  return { rects: out, h: y }
}

// ── Arrows ──────────────────────────────────────────────────────────────────────────────────────────────────────

type Point = [number, number]
/** A line through the points, its corners rounded. */
function path(points: Point[]): string {
  const r = 8
  return points
    .map(([x, y], i) => {
      if (!i) return `M${x} ${y}`
      const next = points[i + 1]
      if (!next) return `L${x} ${y}`
      const [px, py] = points[i - 1]!
      const toward = (tx: number, ty: number) => {
        const d = Math.hypot(tx - x, ty - y) || 1
        const k = Math.min(r, d / 2) / d
        return `${+(x + (tx - x) * k).toFixed(1)} ${+(y + (ty - y) * k).toFixed(1)}`
      }
      return `L${toward(px, py)}Q${x} ${y} ${toward(...next)}`
    })
    .join('')
}

function arrows(canvas: Canvas, tree: Tree, rects: Placed, stacked: boolean): Arrow[] {
  const holds = (a: string, b: string): boolean => tree.parent.get(b) === a || (tree.parent.has(b) && holds(a, tree.parent.get(b)!))
  const leaves = [...rects].filter(([id]) => tree.nodes.get(id)?.kind !== 'text' && !tree.children(id).length)
  const frames = [...rects].filter(([id]) => tree.children(id).length)
  const lanes = { left: 0, right: 0 }
  const gapsUsed = new Map<number, number>()
  return canvas.edges.flatMap((e): Arrow[] => {
    const [a, b] = [rects.get(e.from), rects.get(e.to)]
    if (!a || !b) return []
    const base = { dashed: e.style === 'dashed', head: e.arrow !== false }
    const label = (x: number, y: number, anchor: 'start' | 'middle' | 'end') => (e.label ? { label: { text: e.label, x, y, anchor } } : {})
    const obstacles = leaves.filter(([id]) => id !== e.from && id !== e.to && !holds(e.from, id) && !holds(e.to, id)).map(([, r]) => r)
    const free = (x1: number, y1: number, x2: number, y2: number) => !obstacles.some((r) => r.x < Math.max(x1, x2) + 2 && r.x + r.w > Math.min(x1, x2) - 2 && r.y < Math.max(y1, y2) + 2 && r.y + r.h > Math.min(y1, y2) - 2)
    // A → B and B → A: side by side, the first one's label on one side, the second's on the other.
    const pair = canvas.edges.some((o) => o.from === e.to && o.to === e.from)
    const first = canvas.edges.findIndex((o) => o === e) < canvas.edges.findIndex((o) => o.from === e.to && o.to === e.from)
    const shift = pair ? (first ? -9 : 9) : 0

    // a label stands clear of the borders of the frames its arrow crosses: in the longest stretch between two
    const clear = (from: number, to: number, borders: number[]) => {
      const cuts = [Math.min(from, to), ...borders.filter((v) => v > Math.min(from, to) && v < Math.max(from, to)).sort((m, n) => m - n), Math.max(from, to)]
      const i = cuts.slice(1).reduce((best, v, k) => (v - cuts[k]! > cuts[best + 1]! - cuts[best]! + 1 ? k : best), 0)
      return (cuts[i]! + cuts[i + 1]!) / 2
    }
    const crossed = frames.filter(([id]) => id !== e.from && id !== e.to && holds(id, e.from) !== holds(id, e.to)).map(([, r]) => r)

    // a branch of a tree: down from the parent's left, then into the child
    if (!base.head && b.y >= a.y + a.h && b.x > a.x && b.x < a.x + a.w) {
      const x = a.x + Math.min(10, (b.x - a.x) / 2)
      return [{ ...base, d: path([[x, a.y + a.h], [x, b.y + b.h / 2], [b.x, b.y + b.h / 2]]) }]
    }
    const [top, bottom] = [Math.max(a.y, b.y), Math.min(a.y + a.h, b.y + b.h)]
    if (bottom - top >= 16) {
      const y = (top + bottom) / 2 + shift
      const [x1, x2] = b.x > a.x ? [a.x + a.w, b.x] : [a.x, b.x + b.w]
      if (free(x1, y, x2, y)) return [{ ...base, d: path([[x1, y], [x2, y]]), ...label(clear(x1, x2, crossed.flatMap((f) => [f.x, f.x + f.w])), shift > 0 ? y + 16 : y - 8, 'middle') }]
    }
    const [l, r] = [Math.max(a.x, b.x), Math.min(a.x + a.w, b.x + b.w)]
    if (r - l >= 24) {
      // into a frame from above: beside its title
      const x = (crossed.length ? l + (r - l) * 0.9 : (l + r) / 2) + shift
      const [y1, y2] = b.y > a.y ? [a.y + a.h, b.y] : [a.y, b.y + b.h]
      if (free(x, y1, x, y2)) return [{ ...base, d: path([[x, y1], [x, y2]]), ...label(x + (shift < 0 || crossed.length ? -9 : 9), clear(y1, y2, crossed.flatMap((f) => [f.y, f.y + f.h])) + 4, shift < 0 || crossed.length ? 'end' : 'start') }]
    }
    const down = b.y > a.y
    if (!stacked) {
      // one corner: sideways out of the first then into the second's top, or down then into its side
      const [bx, by] = [b.x + b.w / 2, down ? b.y : b.y + b.h]
      const [ax, ay] = [b.x > a.x ? a.x + a.w : a.x, a.y + a.h * (down ? 0.78 : 0.22)]
      if (free(ax, ay, bx, ay) && free(bx, ay, bx, by)) return [{ ...base, d: path([[ax, ay], [bx, ay], [bx, by]]), ...label(bx - 9, (ay + by) / 2 + 4, 'end') }]
      const [cx, cy] = [a.x + a.w / 2, down ? a.y + a.h : a.y]
      const [ex, ey] = [b.x > cx ? b.x : b.x + b.w, b.y + b.h / 2]
      if (free(cx, cy, cx, ey) && free(cx, ey, ex, ey)) return [{ ...base, d: path([[cx, cy], [cx, ey], [ex, ey]]), ...label((cx + ex) / 2, ey - 8, 'middle') }]
    }
    // over what is in between: out of one side, along it, back in
    const between = obstacles.filter((o) => o.y + o.h > Math.min(a.y, b.y) && o.y < Math.max(a.y + a.h, b.y + b.h))
    const side = lanes.right < 2 ? 'right' : 'left'
    const k = ++lanes[side]
    const edge = side === 'right' ? Math.max(...[a, b, ...between, ...crossed].map((o) => o.x + o.w)) + k * (LANE - 2) : Math.min(...[a, b, ...between, ...crossed].map((o) => o.x)) - k * (LANE - 2)
    const out = (o: Rect) => (side === 'right' ? o.x + o.w : o.x)
    // lanes leave and arrive apart from each other
    const [y1, y2] = [a.y + a.h / 2 + (k - 1.5) * 12, b.y + b.h / 2 + (k - 1.5) * 12]
    // its label in a space between two nodes it passes (or the frames around them), the least taken
    let common = tree.parent.get(e.from)
    while (common && !holds(common, e.to)) common = tree.parent.get(common)
    const [from, to] = [Math.min(a.y, b.y), Math.max(a.y + a.h, b.y + b.h)]
    const stops = tree.children(common).filter((n) => n.kind !== 'text').map((n) => rects.get(n.id)!).filter((s) => s.y < to && s.y + s.h > from).sort((m, n) => m.y - n.y)
    const gaps = stops.slice(1).map((s, i) => [stops[i]!.y + stops[i]!.h, s.y] as const).filter(([m, n]) => n - m >= 24).map(([m, n]) => Math.round((m + n) / 2))
    const gy = gaps.sort((m, n) => (gapsUsed.get(m) ?? 0) - (gapsUsed.get(n) ?? 0) || m - n)[0] ?? Math.round((y1 + y2) / 2)
    gapsUsed.set(gy, (gapsUsed.get(gy) ?? 0) + 1)
    return [{ ...base, d: path([[out(a), y1], [edge, y1], [edge, y2], [out(b), y2]]), ...label(side === 'right' ? edge - 7 - (k - 1) * (LANE - 2) : edge + 7 + (k - 1) * (LANE - 2), gy + 4, side === 'right' ? 'end' : 'start') }]
  })
}

// ── The drawing ─────────────────────────────────────────────────────────────────────────────────────────────────

/** The diagram laid out for a computer (`wide`) or a phone; no positions in the CMS: one under the other for both. */
export function draw(canvas: Canvas, layout: 'wide' | 'narrow'): Drawing {
  const tree = treeOf(canvas)
  const roots = tree.children()
  const scale = tree.placed ? Math.min(1, WIDE / bounds(roots.map((n) => ({ x: n.x!, y: n.y!, ...sizeOf(n) }))).w) : 1
  const stacked = layout === 'narrow' || !tree.placed
  const rects = stacked ? column(canvas, tree, roots, layout === 'narrow' ? NARROW : 480, scale).rects : asDrawn(canvas, tree, roots, scale)
  // a column keeps the room its arrows take on the sides
  const b = stacked ? { ...bounds([...rects.values()]), x: 0, w: layout === 'narrow' ? NARROW : 480 } : bounds([...rects.values()])
  for (const r of rects.values()) Object.assign(r, { x: +(r.x - b.x + 1).toFixed(1), y: +(r.y - b.y + 1).toFixed(1), w: +r.w.toFixed(1), h: +r.h.toFixed(1) })
  // the nodes of a tree are names of spans and commands
  const spans = new Set(canvas.nodes.filter((n) => n.kind !== 'text' && tree.parent.has(n.id) && isTree(canvas, tree, tree.children(tree.parent.get(n.id)))).map((n) => n.id))
  const boxes = canvas.nodes.filter((n) => rects.has(n.id)).map((n): Box => {
    const r = rects.get(n.id)!
    const frame = tree.children(n.id).length > 0
    const inline = !frame && r.h < 40 && linesOf(n.label).length > 1
    return { ...r, id: n.id, shape: frame ? 'frame' : n.kind === 'ellipse' ? 'pill' : n.kind === 'text' ? 'text' : 'box', tone: n.color ?? '', inline, lines: wrap(n.label, inline ? 9999 : r.w, n.kind !== 'text').map((l) => (spans.has(n.id) && l.role === 'title' ? { ...l, mono: true } : l)) }
  })
  // frames first: what they hold is over them
  const depth = (id: string): number => (tree.parent.has(id) ? 1 + depth(tree.parent.get(id)!) : 0)
  boxes.sort((m, n) => +(n.shape === 'frame') - +(m.shape === 'frame') || depth(m.id) - depth(n.id))
  return { width: Math.ceil(b.w + 2), height: Math.ceil(b.h + 2), boxes, arrows: arrows(canvas, tree, rects, stacked) }
}

/** What would not read: a text wider or higher than its box, boxes over one another, a label over a box or past the edge. */
export function drawingIssues(d: Drawing): string[] {
  const out: string[] = []
  const solid = d.boxes.filter((b) => b.shape === 'box' || b.shape === 'pill')
  const over = (a: Rect, b: Rect) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
  for (const b of d.boxes) {
    const widths = b.lines.map((l) => widthOf(l.text, l) + (l.mark ? 16 : 0))
    if ((b.inline ? widths.reduce((n, w) => n + w + 8, 8) : Math.max(0, ...widths) + 12) > b.w) out.push(`${b.id}: text wider than its box`)
    if (!b.inline && b.lines.length * LINE + (b.shape === 'text' ? 0 : 6) > b.h) out.push(`${b.id}: text higher than its box`)
  }
  solid.forEach((a, i) => solid.slice(i + 1).forEach((b) => over(a, b) && out.push(`${a.id} over ${b.id}`)))
  const labels = d.arrows.flatMap(({ label: l }) => {
    if (!l) return []
    const w = widthOf(l.text, { mono: false, role: 'detail' })
    return [{ text: l.text, x: l.anchor === 'start' ? l.x : l.anchor === 'end' ? l.x - w : l.x - w / 2, y: l.y - 10, w, h: 13 }]
  })
  labels.forEach((l, i) => {
    if (l.x < 0 || l.x + l.w > d.width) out.push(`« ${l.text} » past the edge`)
    for (const b of solid) if (over(l, b)) out.push(`« ${l.text} » over ${b.id}`)
    for (const m of labels.slice(i + 1)) if (over(l, m)) out.push(`« ${l.text} » over « ${m.text} »`)
  })
  return out
}
