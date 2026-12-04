'use client'

import { ChevronDown, TextAlignStart } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { TocEntry } from '../lib/mdx-plugins'

// The page's table of contents: extracted at build time (lib/mdx-plugins.ts), drawn on the server, and here only to
// say which headings are on screen — fumadocs' « clerk » style: a line per item, bent where the depth changes, in the
// primary colour along the sections in view. From xl on the right; below, a bar under the page's top that unfolds it.

const x = (depth: number) => (depth <= 2 ? 8.5 : depth === 3 ? 16.5 : 24.5)
const indent = (depth: number) => (depth <= 2 ? 20 : depth === 3 ? 32 : 44)

/** The headings in view, or the last one above the screen's top. */
function useActive(ids: string[]) {
  const [active, setActive] = useState<string[]>([])
  useEffect(() => {
    if (!ids.length) return
    const visible = new Set<string>()
    const update = () => {
      if (visible.size) return setActive(ids.filter((id) => visible.has(id)))
      // nothing in view (a long section): the last heading scrolled past
      const above = ids.filter((id) => (document.getElementById(id)?.getBoundingClientRect().top ?? 1) < 0)
      setActive(above.length ? [above.at(-1)!] : [])
    }
    const observer = new IntersectionObserver(
      (entries) => {
        for (const e of entries) (e.isIntersecting ? visible.add(e.target.id) : visible.delete(e.target.id))
        update()
      },
      { rootMargin: '0px 0px -30% 0px' },
    )
    for (const id of ids) {
      const el = document.getElementById(id)
      if (el) observer.observe(el)
    }
    return () => observer.disconnect()
  }, [ids.join(' ')])
  return active
}

function Items({ toc, active }: { toc: TocEntry[]; active: string[] }) {
  return (
    <div className="relative flex flex-col">
      {toc.map((item, i) => {
        const previous = toc[i - 1]?.depth ?? item.depth
        const bend = previous !== item.depth
        const on = active.includes(item.id)
        const stroke = on ? 'stroke-primary' : 'stroke-foreground/10'
        return (
          <a
            key={item.id}
            href={`#${item.id}`}
            data-active={on}
            className={`prose prose-sm relative py-1.5 scroll-m-4 text-muted-foreground hover:text-accent-foreground transition-colors wrap-anywhere data-[active=true]:text-primary ${i === 0 ? 'pt-0' : ''} ${i === toc.length - 1 ? 'pb-0' : ''}`}
            style={{ paddingInlineStart: indent(item.depth) }}
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              className="absolute -top-1.5 inset-s-0 bottom-0 h-[calc(100%+--spacing(1.5))] -z-1"
              style={{ width: Math.max(x(previous), x(item.depth)) + 8.5 }}
              aria-hidden
            >
              {bend && (
                <path
                  d={`M ${x(previous)} 0 C ${x(previous)} 8 ${x(item.depth)} 4 ${x(item.depth)} 12`}
                  strokeWidth="1"
                  fill="none"
                  className={stroke}
                />
              )}
              <line x1={x(item.depth)} y1={bend ? 12 : 6} x2={x(item.depth)} y2="100%" strokeWidth="1" className={stroke} />
            </svg>
            {item.title}
          </a>
        )
      })}
    </div>
  )
}

export function Toc({ toc }: { toc: TocEntry[] }) {
  const active = useActive(toc.map((t) => t.id))
  const [open, setOpen] = useState(false)
  if (!toc.length) return null
  const current = toc.find((t) => active.includes(t.id))
  return (
    <>
      <div
        id="nd-toc"
        className="sticky top-0 h-dvh flex flex-col [grid-area:toc] w-(--toc-width) pt-12 pe-4 pb-2 max-xl:hidden"
      >
        <h3 id="toc-title" className="inline-flex items-center gap-1.5 text-sm text-muted-foreground">
          <TextAlignStart className="size-4" />
          On this page
        </h3>
        <div className="relative min-h-0 text-sm overflow-x-clip overflow-y-auto overscroll-contain [scrollbar-width:none] mask-[linear-gradient(to_bottom,transparent,white_16px,white_calc(100%-16px),transparent)] py-3 ms-px">
          <Items toc={toc} active={active} />
        </div>
      </div>
      <div data-toc-popover className="sticky top-(--header-height) z-10 [grid-area:toc-popover] h-(--toc-popover-height) xl:hidden">
        <header className={`border-b backdrop-blur-sm transition-colors ${open ? 'bg-background shadow-lg' : 'bg-background/80'}`}>
          <button
            type="button"
            aria-expanded={open}
            onClick={() => setOpen(!open)}
            className="flex w-full h-10 items-center text-sm text-muted-foreground gap-2.5 px-4 py-2.5 text-start focus-visible:outline-hidden [&_svg]:size-4 md:px-6"
          >
            <svg viewBox="0 0 24 24" className="shrink-0" aria-hidden>
              <circle cx="12" cy="12" r="11" fill="none" strokeWidth="2" className="stroke-current/25" />
              <circle
                cx="12"
                cy="12"
                r="11"
                fill="none"
                strokeWidth="2"
                strokeDasharray={`${(2 * Math.PI * 11 * (toc.findIndex((t) => t === current) + 1)) / toc.length} 100`}
                transform="rotate(-90 12 12)"
                className="stroke-primary transition-all"
              />
            </svg>
            <span className="grid flex-1 *:my-auto *:row-start-1 *:col-start-1">
              <span className={`truncate transition-opacity ${current && !open ? 'opacity-100 text-foreground' : 'opacity-0'}`}>{current?.title}</span>
              <span className={`transition-opacity ${current && !open ? 'opacity-0' : 'opacity-100'}`}>On this page</span>
            </span>
            <ChevronDown className={`shrink-0 transition-transform mx-0.5 ${open ? 'rotate-180' : ''}`} />
          </button>
          {open && (
            <div className="flex flex-col px-4 pb-4 md:px-6 max-h-[50vh] overflow-y-auto" onClick={(e) => (e.target as Element).closest('a') && setOpen(false)}>
              <Items toc={toc} active={active} />
            </div>
          )}
        </header>
      </div>
    </>
  )
}
