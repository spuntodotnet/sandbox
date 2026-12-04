'use client'

import { navigate } from '@spunto/boiler/navigation'
import { FileText, Hash, Search, X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { SearchEntry } from '../lib/docs'

// The search, as fumadocs' dialog looked: ⌘K / Ctrl K or a search button (`data-search`, drawn by the server), a
// <dialog>, results as one types. It reads /api/search — every page and every heading with its text, a file of the
// export — fetched once, at the first opening, and searched in the browser: all the words must be there, a title
// counts more than the text.

let index: Promise<SearchEntry[]> | undefined
const load = () => (index ??= fetch('/api/search').then((r) => r.json()))

type Hit = SearchEntry & { excerpt?: string }

function search(all: SearchEntry[], query: string): Hit[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (!words.length) return []
  return all
    .flatMap((entry) => {
      const title = entry.title.toLowerCase()
      const text = entry.text.toLowerCase()
      let score = entry.page ? 0 : 1 // a page before one of its headings, all else equal
      for (const w of words) {
        if (!title.includes(w) && !text.includes(w)) return []
        score += (title.includes(w) ? 10 : 0) + Math.min(text.split(w).length - 1, 5)
      }
      const at = text.indexOf(words[0]!)
      const excerpt = at < 0 ? undefined : `${at > 40 ? '…' : ''}${entry.text.slice(Math.max(0, at - 40), at + 100).trim()}…`
      return [{ ...entry, excerpt, score }]
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, 20)
}

export function SearchDialog() {
  const dialog = useRef<HTMLDialogElement>(null)
  const [query, setQuery] = useState('')
  const [all, setAll] = useState<SearchEntry[] | null>(null)
  const [selected, setSelected] = useState(0)
  const hits = useMemo(() => (all ? search(all, query) : []), [all, query])

  useEffect(() => {
    const open = () => {
      if (dialog.current?.open) return
      dialog.current?.showModal()
      void load().then(setAll)
    }
    const onClick = (e: MouseEvent) => (e.target as Element).closest('[data-search]') && open()
    const onKey = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() === 'k' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault()
        open()
      }
    }
    document.addEventListener('click', onClick)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('click', onClick)
      document.removeEventListener('keydown', onKey)
    }
  }, [])

  useEffect(() => setSelected(0), [query])

  function go(url: string) {
    dialog.current?.close()
    setQuery('')
    navigate(url)
  }

  return (
    <dialog
      ref={dialog}
      aria-label="Search"
      onClick={(e) => e.target === dialog.current && dialog.current.close()}
      className="fixed left-1/2 top-4 md:top-[calc(50%-250px)] z-50 m-0 w-[calc(100%-1rem)] max-w-screen-sm -translate-x-1/2 overflow-hidden rounded-xl border bg-popover p-0 text-popover-foreground shadow-2xl shadow-black/50 backdrop:bg-overlay backdrop:backdrop-blur-xs open:animate-fd-dialog-in"
    >
      <div className="flex flex-row items-center gap-2 p-3">
        <Search className="size-5 text-muted-foreground" />
        <input
          autoFocus
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') (e.preventDefault(), setSelected((s) => Math.min(s + 1, hits.length - 1)))
            else if (e.key === 'ArrowUp') (e.preventDefault(), setSelected((s) => Math.max(s - 1, 0)))
            else if (e.key === 'Enter' && hits[selected]) (e.preventDefault(), go(hits[selected].url))
          }}
          placeholder="Search"
          aria-label="Search"
          className="w-0 flex-1 bg-transparent text-lg placeholder:text-muted-foreground focus-visible:outline-none"
        />
        <button
          type="button"
          aria-label="Close Search"
          onClick={() => dialog.current?.close()}
          className="inline-flex items-center justify-center rounded-md border p-1.5 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-accent-foreground"
        >
          <X className="size-3.5" />
        </button>
      </div>
      {query.trim() && (
        <div className="max-h-[460px] overflow-y-auto border-t p-1">
          {all && hits.length === 0 && <div className="py-12 text-center text-sm text-muted-foreground">No results found</div>}
          {hits.map((hit, i) => (
            <a
              key={hit.url}
              href={hit.url}
              aria-selected={i === selected}
              onMouseMove={() => setSelected(i)}
              onClick={(e) => (e.preventDefault(), go(hit.url))}
              className="relative flex select-none flex-row items-start gap-2 rounded-lg p-2 text-start text-sm aria-selected:bg-accent aria-selected:text-accent-foreground"
            >
              {hit.page && <div role="none" className="absolute start-4.5 inset-y-0 w-px bg-border" />}
              {hit.page ? <Hash className="relative ms-6 mt-0.5 size-4 shrink-0 text-muted-foreground" /> : <FileText className="mt-0.5 size-4 shrink-0 text-muted-foreground" />}
              <span className="min-w-0">
                <span className={hit.page ? '' : 'font-medium'}>{hit.title}</span>
                {hit.excerpt && <span className="mt-0.5 block truncate text-xs text-muted-foreground">{hit.excerpt}</span>}
              </span>
            </a>
          ))}
        </div>
      )}
    </dialog>
  )
}
