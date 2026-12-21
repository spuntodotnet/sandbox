'use client'

import { useEffect, useRef, useState } from 'react'
import { PROMPT, STEPS, TITLE, type TermLine } from '../lib/session'

/* A terminal on someone's own machine: a box made from ubuntu:24.04, a counter left running in it, the box paused
   (`sbx ls` says so), resumed — the counter carried on —, then forked, the copy counting too. The quickstart's
   commands, and what `sbx` prints for them (lib/session.ts).

   Each command is typed, then its output comes after as long as the command took when it was measured: 2.5 s for the
   run, 819 ms for the pause, 336 ms for the resume, 1.2 s for the fork — which the design system's `TerminalFrame`
   (one pause per line, whatever the line) can't say, hence this one. It scrolls as a terminal does, the newest line
   at the bottom; it plays only on screen, and without motion (or before it is seen) it is the whole session. */

const TYPE_MS = 18
const typing = (cmd: string) => Math.min(1100, 260 + cmd.length * TYPE_MS)
/** How long each step stays: typing, the command's own time, and time to read what it printed. */
const LENGTHS = STEPS.map((s, i) => typing(s.cmd) + s.takes + (i === STEPS.length - 1 ? 4200 : s.out.length ? 1300 : 600))
const LAST = STEPS.length - 1

const KEYFRAMES = `@keyframes sbx-type { from { clip-path: inset(0 100% 0 0) } to { clip-path: inset(0 0 0 0) } }
@keyframes sbx-in { from { opacity: 0 } to { opacity: 1 } }
@media (prefers-reduced-motion: reduce) { [data-sbx-anim] { animation: none !important } }`

function Line({ line, delay }: { line: TermLine; delay: number }) {
  return (
    <div data-sbx-anim="" className={line.dim ? 'text-stone-200/50' : undefined} style={{ animation: `sbx-in 1ms linear ${delay}ms both` }}>
      {line.b && <span className="font-bold text-(--signal)">{line.b}</span>}
      {line.text}
      {line.d && <span className="text-stone-200/50">{line.d}</span>}
      {!line.b && !line.text && !line.d && ' '}
    </div>
  )
}

export function SessionTerminal({ caption }: { caption: string }) {
  const ref = useRef<HTMLDivElement>(null)
  const screen = useRef<HTMLDivElement>(null)
  // `loop` keys a new session's lines: new elements, so their typing plays again.
  const [{ step, loop, playing }, set] = useState({ step: LAST, loop: 0, playing: false })

  useEffect(() => {
    const el = ref.current
    if (!el || matchMedia('(prefers-reduced-motion: reduce)').matches) return
    const io = new IntersectionObserver(([e]) =>
      set((s) => (e.isIntersecting === s.playing ? s : e.isIntersecting ? { step: 0, loop: s.loop + 1, playing: true } : { ...s, playing: false })),
    )
    io.observe(el)
    return () => io.disconnect()
  }, [])

  // The session starts at the top of the screen and scrolls as a terminal does once it is full (a `justify-end`
  // screen left 70 % of it empty at the first line).
  useEffect(() => {
    const el = screen.current
    if (el) el.scrollTop = el.scrollHeight
  }, [step, loop])

  useEffect(() => {
    if (!playing) return
    const t = setTimeout(() => set((s) => (s.step === LAST ? { ...s, step: 0, loop: s.loop + 1 } : { ...s, step: s.step + 1 })), LENGTHS[step])
    return () => clearTimeout(t)
  }, [playing, step])

  return (
    <div ref={ref} className="flex flex-col gap-3">
      <style>{KEYFRAMES}</style>
      <div translate="no" className="overflow-hidden rounded-[calc(var(--radius)*2)] border border-white/10 bg-code-surface text-stone-200 shadow-[0_30px_80px_-24px_rgb(0_0_0/0.55)]">
        <div className="relative flex items-center gap-1.5 border-b border-white/10 px-3.5 py-2.5">
          <span className="h-2.5 w-2.5 rounded-full bg-[#ff5f57]/85" />
          <span className="h-2.5 w-2.5 rounded-full bg-[#febc2e]/85" />
          <span className="h-2.5 w-2.5 rounded-full bg-[#28c840]/85" />
          <span className="pointer-events-none absolute inset-x-0 text-center font-mono text-[11px] text-stone-200/55">{TITLE}</span>
        </div>
        <div ref={screen} className="flex h-[24rem] flex-col overflow-hidden px-4 pt-4 pb-5 font-mono text-[11.5px] leading-[1.62] break-all whitespace-pre-wrap md:h-[27rem] md:px-5 md:text-[13px]">
          {STEPS.slice(0, step + 1).map((s, i) => {
            const current = playing && i === step
            const typed = current ? typing(s.cmd) : 0
            return (
              <div key={`${loop}-${i}`}>
                <div>
                  <span className="text-(--signal)">{PROMPT} </span>
                  <span data-sbx-anim="" style={{ animation: current ? `sbx-type ${typed}ms steps(${Math.max(8, Math.round(s.cmd.length / 2))}) both` : 'none' }}>
                    {s.cmd}
                  </span>
                </div>
                {s.now?.map((l, j) => <Line key={`n${j}`} line={l} delay={current ? typed + 60 : 0} />)}
                {s.out.map((l, j) => (
                  <Line key={j} line={l} delay={current ? typed + s.takes + j * 40 : 0} />
                ))}
              </div>
            )
          })}
          {step === LAST && (
            <div data-sbx-anim="" style={{ animation: playing ? `sbx-in 1ms linear ${typing(STEPS[LAST].cmd) + STEPS[LAST].takes + 300}ms both` : 'none' }}>
              <span className="text-(--signal)">{PROMPT} </span>
              <span className="inline-block h-[1.1em] w-[0.55em] translate-y-[0.2em] bg-stone-200/70" />
            </div>
          )}
        </div>
      </div>
      <p className="flex items-center gap-2 self-end font-mono text-[11px] text-surface-muted">
        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-surface-accent" />
        {caption}
      </p>
    </div>
  )
}
