import { TerminalFrame, type TerminalLine } from '@spunto/design-system/marketing'
import { PROMPT, STEPS, TITLE, type TermLine } from '../lib/session'

/* A terminal on someone's own machine: a box made from ubuntu:24.04, a counter left running in it, the box paused
   (`sbx ls` says so), resumed — the counter carried on —, then forked, the copy counting too. The quickstart's
   commands, and what `sbx` prints for them (lib/session.ts).

   The design system's `TerminalFrame` plays it: each command is typed, and its `takes` is how long the command took
   when it was measured (2.5 s for the run, 819 ms for the pause, 336 ms for the resume, 1.2 s for the fork) — the
   output comes after that long. It plays only on screen; without motion it is the whole session. */

const out = (l: TermLine): TerminalLine =>
  l.dim
    ? { kind: 'dim', text: l.text }
    : { kind: 'out', spans: [...(l.b ? [{ text: l.b, tone: 'strong' as const }] : []), ...(l.text ? [{ text: l.text }] : []), ...(l.d ? [{ text: l.d, tone: 'dim' as const }] : [])] }

/** The session, line by line: a command (`takes` = how long it took), what the terminal printed while it ran (`now`, at
 *  once), then its output. */
const LINES: TerminalLine[] = STEPS.flatMap((s): TerminalLine[] => {
  const now = (s.now ?? []).map(out)
  const lines = [{ kind: 'cmd' as const, text: s.cmd, takes: now.length ? 150 : s.takes }, ...now, ...s.out.map(out)]
  if (now.length) now[now.length - 1].takes = s.takes
  return lines
})

export function SessionTerminal({ caption }: { caption: string }) {
  return (
    <div className="flex flex-col gap-3">
      <TerminalFrame lines={LINES} title={TITLE} prompt={PROMPT} rows={14} endPrompt speed={{ char: 18, line: 400, hold: 4200 }} />
      <p className="flex items-center gap-2 self-end font-mono text-[11px] text-surface-muted">
        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-surface-accent" />
        {caption}
      </p>
    </div>
  )
}
