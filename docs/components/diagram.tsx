// A diagram of the docs (lib/diagram.ts): SVG written by the server, no script. Two drawings of the same whiteboard, the
// one that fits shown by a container query: letters keep their size on a phone. Colours are the design system's tokens,
// so the dark theme is the same drawing.
import { useId } from 'react'
import { type Arrow, type Box, type Canvas, DETAIL, diagramText, draw, type Drawing, LINE, type Line, MONO, TITLE, widthOf } from '../lib/diagram'

/** The CMS's colours, as what they mean here. */
const TONES: Record<string, string> = {
  blue: 'var(--info)',
  purple: 'var(--primary)',
  pink: 'var(--primary)',
  green: 'var(--success)',
  yellow: 'var(--warning)',
  orange: 'var(--warning)',
  red: 'var(--destructive)',
}
const MARKS = { '✓': 'M1 5.5 4 8.5 9.5 2', '✗': 'M1.5 1.5 8.5 8.5M8.5 1.5 1.5 8.5' }
const INK = 'color-mix(in oklab, var(--foreground) 55%, var(--background))'
const mix = (c: string, pct: number, on = 'var(--background)') => `color-mix(in oklab, ${c} ${pct}%, ${on})`

function Words({ line: l, x, y, middle }: { line: Line; x: number; y: number; middle?: boolean }) {
  return (
    <>
      {l.mark && <path d={MARKS[l.mark]} transform={`translate(${x} ${y - 9})`} fill="none" stroke={l.mark === '✓' ? 'var(--success)' : 'var(--destructive)'} strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" />}
      <text
        x={l.mark ? x + 16 : x}
        y={y}
        textAnchor={middle ? 'middle' : undefined}
        fontFamily={l.mono ? 'var(--font-mono)' : undefined}
        fontSize={l.mono ? MONO : l.role === 'title' ? TITLE : DETAIL}
        fontWeight={l.role === 'title' ? 600 : 400}
        fill={l.role === 'title' ? 'var(--foreground)' : 'var(--muted-foreground)'}
        xmlSpace="preserve"
      >
        {l.text}
      </text>
    </>
  )
}

function Shape({ box: b }: { box: Box }) {
  const tone = TONES[b.tone]
  const frame = b.shape === 'frame'
  let x = b.x + 12
  const top = b.y + (b.h - b.lines.length * LINE) / 2 + 13.5
  const alone = b.lines.length === 1 && b.shape !== 'text' && !b.lines[0]!.mono
  return (
    <g>
      {b.shape !== 'text' && (
        <rect
          x={b.x}
          y={b.y}
          width={b.w}
          height={b.h}
          rx={b.shape === 'pill' ? Math.min(b.h / 2, 20) : frame ? 12 : 8}
          fill={frame ? mix(tone ?? 'var(--foreground)', tone ? 5 : 2.5) : tone ? mix(tone, 10) : 'var(--popover)'}
          stroke={tone ? mix(tone, frame ? 40 : 65) : mix('var(--foreground)', frame ? 14 : 24)}
          strokeWidth={tone && !frame ? 1.5 : 1}
        />
      )}
      {b.inline
        ? b.lines.map((l, i) => {
            const at = x
            x += widthOf(l.text, l) + 8
            return <Words key={i} line={l} x={at} y={b.y + b.h / 2 + 4.5} />
          })
        : b.lines.map((l, i) => <Words key={i} line={l} x={alone ? b.x + b.w / 2 : x} y={top + i * LINE} middle={alone} />)}
    </g>
  )
}

function Line({ arrow: a, head }: { arrow: Arrow; head: string }) {
  return <path d={a.d} fill="none" stroke={INK} strokeWidth={1.5} strokeDasharray={a.dashed ? '5 4' : undefined} markerEnd={a.head ? `url(#${head})` : undefined} />
}

function Svg({ drawing: d, id, className }: { drawing: Drawing; id: string; className: string }) {
  return (
    <svg aria-hidden="true" viewBox={`0 0 ${d.width} ${d.height}`} width={d.width} height={d.height} className={`mx-auto h-auto max-w-full ${className}`}>
      <defs>
        <marker id={id} viewBox="0 0 10 10" refX={8.5} refY={5} markerWidth={7} markerHeight={7} orient="auto-start-reverse">
          <path d="M1.5 1.5 8.5 5 1.5 8.5" fill="none" stroke={INK} strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" />
        </marker>
      </defs>
      {d.boxes.filter((b) => b.shape === 'frame').map((b) => <Shape key={b.id} box={b} />)}
      {d.arrows.map((a, i) => <Line key={i} arrow={a} head={id} />)}
      {d.boxes.filter((b) => b.shape !== 'frame').map((b) => <Shape key={b.id} box={b} />)}
      {d.arrows.map(({ label: l }, i) => l && (
        <text key={i} x={l.x} y={l.y} textAnchor={l.anchor} fontSize={DETAIL} fontWeight={500} fill="var(--foreground)" stroke="var(--background)" strokeWidth={4} strokeLinejoin="round" paintOrder="stroke">
          {l.text}
        </text>
      ))}
    </svg>
  )
}

export function Diagram({ canvas }: { canvas: Canvas }) {
  const id = useId()
  const { title, lines } = diagramText(canvas)
  return (
    <figure className="@container my-6 rounded-xl border border-border bg-background px-3 py-4">
      <figcaption id={`${id}-title`} className="mb-4 text-center text-[13px] text-muted-foreground">
        {title}
      </figcaption>
      <div role="img" aria-labelledby={`${id}-title`} aria-describedby={`${id}-text`}>
        <Svg drawing={draw(canvas, 'narrow')} id={`${id}-n`} className="@min-[670px]:hidden" />
        <Svg drawing={draw(canvas, 'wide')} id={`${id}-w`} className="hidden @min-[670px]:block" />
      </div>
      <p id={`${id}-text`} className="sr-only">
        {`${lines.join('. ')}.`}
      </p>
    </figure>
  )
}
