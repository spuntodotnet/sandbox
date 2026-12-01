import { ROOT_CONTEXT, SpanKind, SpanStatusCode, TraceFlags, context, createContextKey, isSpanContextValid, trace, type Attributes, type Context, type Span } from "@opentelemetry/api"

import { SandboxError } from "./types"

// ── Traces (OpenTelemetry) ──────────────────────────────────────────────────
//
// Against `@opentelemetry/api` only, as a library should be: without an SDK loaded by the host,
// every span below is the API's no-op and nothing is exported — the engine never exports anything
// itself. Two kinds of traces (Spunto's decision, coderhammer/spunto#911):
//
//  - the **synchronous part** of an operation: `engine.<op>`, a child of the span active at the
//    call (the host's request), and its steps under it — what the caller waits for;
//  - what goes on **after the answer** (a boot, writing a RAM, a fork's memory, a build): a trace
//    of its own, `sandbox.<what>`, a root (`root: true`) with a span link to the operation that
//    started it (`spunto.link=triggered_by`). Its trace id is given back in the answer
//    (`asyncTraceId`), for the caller to keep with its own span and events.
//
// Steps (`step`) and host commands (`run`, Firecracker's API, the registry) only make spans inside
// an operation of the engine: `describe`, `list` and the like, polled every 100 ms, make none, and
// neither do the sweeps on timers.

const VERSION = process.env.SBX_BUILD_VERSION ?? "dev"
/** Set by `op` and `background`: we are inside an operation of the engine, its steps are traced. */
const TRACED = createContextKey("@spunto/sandbox traced")

// Asked each time, not kept: a provider registered after the engine was loaded is the one used.
export const tracer = () => trace.getTracer("@spunto/sandbox", VERSION)

export const traced = () => context.active().getValue(TRACED) === true

/** An error on a span: its message, its `SandboxError.code`. */
export function failed(span: Span, err: unknown) {
  if (err instanceof Error) span.recordException(err)
  if (err instanceof SandboxError) span.setAttribute("error.type", err.code)
  span.setStatus({ code: SpanStatusCode.ERROR, message: err instanceof Error ? err.message : String(err) })
}

/** `quiet`: a failure is said (`error.type`), not an error of the span — a probe's answer (`zfs list` of what is not there). */
function within<T>(span: Span, parent: Context, fn: (span: Span) => Promise<T>, quiet = false): Promise<T> {
  return context.with(trace.setSpan(parent, span).setValue(TRACED, true), async () => {
    try {
      return await fn(span)
    } catch (err) {
      if (quiet) span.setAttribute("error.type", err instanceof SandboxError ? err.code : "failed")
      else failed(span, err)
      throw err
    } finally {
      span.end()
    }
  })
}

/** The synchronous part of an operation of the engine: `engine.<name>`, a child of the caller's active span. */
export function op<T>(name: string, attributes: Attributes, fn: (span: Span) => Promise<T>): Promise<T> {
  return within(tracer().startSpan(`engine.${name}`, { kind: SpanKind.INTERNAL, attributes }), context.active(), fn)
}

/** A step of an operation, a span under the current one — none outside an operation. */
export function step<T>(name: string, attributes: Attributes | undefined, fn: (span?: Span) => Promise<T>, opts: { quiet?: boolean } = {}): Promise<T> {
  if (!traced()) return fn()
  return within(tracer().startSpan(name, { attributes }), context.active(), fn, opts.quiet)
}

/** `step`, for a synchronous one (the registry's write). */
export function stepSync<T>(name: string, attributes: Attributes | undefined, fn: () => T): T {
  if (!traced()) return fn()
  const span = tracer().startSpan(name, { attributes })
  try {
    return fn()
  } catch (err) {
    failed(span, err)
    throw err
  } finally {
    span.end()
  }
}

/** What a background trace ended as (`async.outcome`): `running`, `paused`, `stopped`, `ready`, `error`, `missing`… */
export type Outcome = { outcome: string; detail?: string }

/**
 * A trace for what an operation leaves running after its answer: a new root, `name`, linked to the
 * span active now (`spunto.link=triggered_by`). `traceId` is for the answer — undefined when no SDK
 * is loaded (the no-op's id is invalid) or the trace is not sampled (nobody would find it). The
 * operation's own span says it too (`async.trace_id`, `async.span_id`). `run` does the work under
 * it, and ends it with what `outcome` reads once it is done (an error thrown is `error`).
 */
export function background(name: string, attributes: Attributes) {
  const trigger = trace.getActiveSpan()
  const by = trigger?.spanContext()
  const root = tracer().startSpan(
    name,
    {
      root: true,
      kind: SpanKind.CONSUMER,
      attributes,
      links: by && isSpanContextValid(by) ? [{ context: by, attributes: { "spunto.link": "triggered_by" } }] : [],
    },
    ROOT_CONTEXT,
  )
  const sc = root.spanContext()
  const traceId = isSpanContextValid(sc) && (sc.traceFlags & TraceFlags.SAMPLED) === TraceFlags.SAMPLED ? sc.traceId : undefined
  if (traceId) trigger?.setAttributes({ "async.trace_id": traceId, "async.span_id": sc.spanId })
  return {
    traceId,
    run<T>(fn: () => Promise<T>, outcome: () => Outcome): Promise<T> {
      return within(root, ROOT_CONTEXT, async (span) => {
        let result: T
        try {
          result = await fn()
        } catch (err) {
          span.setAttribute("async.outcome", "error")
          throw err
        }
        const o = outcome()
        span.setAttributes({ "async.outcome": o.outcome, ...(o.detail ? { "async.detail": o.detail } : {}) })
        if (o.outcome === "error") span.setStatus({ code: SpanStatusCode.ERROR, message: o.detail })
        return result
      })
    },
  }
}

export type Background = ReturnType<typeof background>

/** Attributes on the current step — nothing outside an operation. */
export function annotate(attributes: Attributes) {
  if (traced()) trace.getActiveSpan()?.setAttributes(attributes)
}

/** An event on the current step — nothing outside an operation. */
export function mark(event: string, attributes?: Attributes) {
  if (traced()) trace.getActiveSpan()?.addEvent(event, attributes)
}

/** No step traced within: a loop that polls (`waitInactive`) is one span, not one per look. */
export const untraced = <T>(fn: () => T): T => context.with(context.active().setValue(TRACED, false), fn)

/** Out of any trace: work that outlives the call that started it and belongs to none (sweeps, timers, clean-ups). */
export const detached = <T>(fn: () => T): T => context.with(ROOT_CONTEXT, fn)

/** `{ asyncTraceId }` when there is one, nothing otherwise: an answer's field stays absent rather than undefined. */
export const asyncTrace = (traceId: string | undefined) => (traceId ? { asyncTraceId: traceId } : {})

/** `fn` as a step: the same function, with a span around each call made inside an operation. */
export function stepOf<P extends unknown[]>(name: string, attributes: (...args: P) => Attributes | undefined) {
  return <F extends (...args: [...P, ...any[]]) => Promise<unknown>>(fn: F): F => ((...args: Parameters<F>) => step(name, attributes(...(args as unknown as P)), () => fn(...args))) as F
}
