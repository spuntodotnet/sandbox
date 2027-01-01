"use client"

// The search of the docs, ⌘K — it asks Boiler's `/_search`. The design system's own (`DocsSearch`, in its Boiler docs
// look) is not exported, and its page puts the whole tree in one section: the site draws its page (docs-page.tsx) with
// the sections of the CMS, and this search, the same one.

import { useEffect, useRef, useState } from "react"
import { FileTextIcon, HashIcon } from "lucide-react"

import {
  CommandPalette,
  CommandPaletteEmpty,
  CommandPaletteGroup,
  CommandPaletteInput,
  CommandPaletteItem,
  CommandPaletteList,
  CommandPaletteLoading,
  CommandPaletteTrigger,
} from "@spunto/design-system"

type Hit = { href: string; title: string; icon: string | null; excerpt: string; anchor?: string }

/**
 * The search of the docs: a trigger in the sidebar and ⌘K anywhere. It asks `${base}/_search` (Boiler's
 * `docsRoutes()`), which searches what the server keeps in memory — no index sent to the browser.
 */
export function DocsSearch({ base, labels }: { base: string; labels: { search: string; placeholder: string; empty: string; results: string } }) {
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLDivElement>(null)
  const [query, setQuery] = useState("")
  const [hits, setHits] = useState<Hit[]>([])
  const [loading, setLoading] = useState(false)

  useEffect(() => {
    const q = query.trim()
    if (!q) {
      setHits([])
      setLoading(false)
      return
    }
    setLoading(true)
    const controller = new AbortController()
    // a request per pause in the typing, not per key
    const timer = setTimeout(async () => {
      try {
        const res = await fetch(`${base}/_search?q=${encodeURIComponent(q)}`, { headers: { accept: "application/json" }, signal: controller.signal })
        setHits(res.ok ? ((await res.json()) as { hits: Hit[] }).hits : [])
        setLoading(false)
      } catch {
        // aborted by the next keystroke
      }
    }, 150)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [base, query])

  // The tree is drawn twice (the sidebar, the phone's drawer), this search with it: ⌘K opens one, the one in sight, else the first.
  const toggle = (next: boolean) => {
    const all = [...document.querySelectorAll("[data-docs-search]")]
    if (!next || (all.find((e) => e.checkVisibility()) ?? all[0]) === trigger.current) setOpen(next)
  }

  return (
    <>
      <div ref={trigger} data-docs-search>
        <CommandPaletteTrigger onClick={() => setOpen(true)} className="w-full">{labels.search}</CommandPaletteTrigger>
      </div>
      <CommandPalette open={open} onOpenChange={toggle} value={query} onValueChange={setQuery} filter={null} loading={loading} label={labels.search}>
        <CommandPaletteInput placeholder={labels.placeholder} escHint />
        <CommandPaletteList>
          <CommandPaletteEmpty>{query.trim() ? labels.empty : null}</CommandPaletteEmpty>
          <CommandPaletteLoading />
          {hits.length > 0 && (
            <CommandPaletteGroup heading={labels.results}>
              {hits.map((hit) => (
                <CommandPaletteItem
                  key={hit.href}
                  value={hit.href}
                  icon={hit.icon ? <span className="text-sm leading-none">{hit.icon}</span> : hit.anchor ? <HashIcon /> : <FileTextIcon />}
                  href={hit.href}
                >
                  <span className="flex min-w-0 flex-col">
                    <span className="truncate">{hit.title}</span>
                    <span className="truncate text-xs text-muted-foreground">{hit.excerpt}</span>
                  </span>
                </CommandPaletteItem>
              ))}
            </CommandPaletteGroup>
          )}
        </CommandPaletteList>
      </CommandPalette>
    </>
  )
}
