import { pauseWriteRate } from "./throttle"
import { mark, step } from "./trace"

// ── One pause at a time ─────────────────────────────────────────────────────
// A pause writes a box's RAM twice, gigabytes each time, on the disks every other box reads and writes. ZFS serves all the
// zvols with one pool of threads: filled by those writes, it keeps the neighbours' reads waiting, and the one thread a
// Firecracker has for its disks, its network and MMDS waits with them: a box lost its network for seconds. Two pauses
// at once were far worse than twice one. So they take turns. A box that waits still runs: a start, a stop or a destroy takes
// it out of the queue (`leave`). Its turn ends once its RAM is written: what is left, a `zpool sync` then the end of its VMM
// (ZFS syncs the pool again as each of its disks is closed), writes none of it and takes many seconds on busy disks. The next
// one does not wait for that.
//
// In memory only: a daemon that restarts finds these boxes `stopping`, and queues them again (`resume`, host.ts).
// The pool panic is no pause of this kind (it writes nothing) and never waits here.

/** A pause that waited this long goes, whatever is being written. */
export const PAUSE_WAIT_MAX_MS = 10 * 60_000
/**
 * At once, when a start is refused for lack of memory: the RAM of the boxes that wait is what it needs. One, as ever, with
 * `SPUNTO_FC_PAUSE_WRITE_MB_S` set: two writing together is what that setting is there to spare the neighbours.
 */
const hurriedMax = () => (pauseWriteRate() ? 1 : 2)

type Turn = { handle: string; since: number; timer?: NodeJS.Timeout; go: (granted: boolean) => void }
const waiting: Turn[] = []
/** The boxes whose RAM is being written. */
const writing = new Set<string>()
/** Those whose RAM is written and that gave their turn back, their pause not over yet: paused for good, they count for no one's turn. */
const ending = new Set<string>()

export const isWaiting = (handle: string) => waiting.some((t) => t.handle === handle)
/** Its pause has begun and goes to its end: its RAM is being written, or is and its VMM is about to go. */
export const isWriting = (handle: string) => writing.has(handle) || ending.has(handle)

/** Out of the queue, its turn come (`granted`) or given up. In the same tick, so that no one sees it neither waiting nor writing. */
function take(turn: Turn, granted: boolean) {
  const i = waiting.indexOf(turn)
  if (i < 0) return
  waiting.splice(i, 1)
  clearTimeout(turn.timer)
  if (granted) writing.add(turn.handle)
  turn.go(granted)
}

/** Nothing is being written any more: the next one goes. */
function next() {
  if (!writing.size && waiting.length) take(waiting[0]!, true)
}

/**
 * `fn` once it is this box's turn, given how long it waited. False, `fn` not run: it left the queue meanwhile (`leave`).
 * Nothing is awaited before it is in the queue, or writing. `fn` may call `written` before it is done: the next one goes then,
 * and this box stays `isWriting` until `fn` ends. Otherwise its turn ends with `fn`; once, either way.
 */
export async function inTurn(handle: string, fn: (waitedMs: number, written: () => void) => Promise<void>): Promise<boolean> {
  const since = performance.now()
  if (!writing.size && !waiting.length) writing.add(handle)
  else {
    const granted = await step("vmm.pause_turn", { "sandbox.handle": handle, "vmm.pause_turn.ahead": writing.size + waiting.length }, () =>
      new Promise<boolean>((go) => {
        const turn: Turn = { handle, since, go }
        turn.timer = setTimeout(() => {
          console.warn(`[firecracker] ${handle}: its pause waited ${PAUSE_WAIT_MAX_MS / 60_000} min, it goes now (${writing.size} being written, ${waiting.length - 1} more waiting)`)
          mark("waited too long")
          take(turn, true)
        }, PAUSE_WAIT_MAX_MS)
        turn.timer.unref()
        waiting.push(turn)
      }),
    )
    if (!granted) return false
  }
  try {
    await fn(Math.round(performance.now() - since), () => {
      if (!writing.delete(handle)) return
      ending.add(handle)
      next()
    })
  } finally {
    ending.delete(handle)
    if (writing.delete(handle)) next()
  }
  return true
}

/** This box gives up its place: nothing of its RAM was written, it runs on. */
export function leave(handle: string) {
  for (const t of waiting.filter((t) => t.handle === handle)) take(t, false)
}

/** A start was refused for lack of memory: the next pause goes now, two at once at most, none sooner when their writes are bounded (`hurriedMax`). What the refusal says of it, if any waits. */
export function hurry(): string {
  const n = waiting.length
  if (!n) return ""
  const goes = writing.size < hurriedMax()
  if (goes) take(waiting[0]!, true)
  return ` — ${n} pause${n > 1 ? "s" : ""} waiting to free theirs, ${goes ? "the next one goes now" : `${writing.size} being written already`}`
}

/** As after a restart of the daemon: no one waits, no one writes (a test's restart). */
export function resetPauses() {
  for (const t of [...waiting]) take(t, false)
  writing.clear()
  ending.clear()
}
