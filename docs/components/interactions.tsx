'use client'

import { useLocation } from '@spunto/boiler/navigation'
import { useEffect } from 'react'

// The behaviour of the buttons the server draws (components/docs-shell.tsx, mdx.tsx, docs-page.tsx), delegated from
// the document: one listener for every page, nothing hydrated per button, and they work for pages a client navigation
// brings in. A button that copies says so for two seconds (`data-checked`).

function copied(button: HTMLElement) {
  button.toggleAttribute('data-checked', true)
  const label = button.querySelector('[data-label]')
  const before = label?.textContent
  if (label) label.textContent = 'Copied Markdown'
  setTimeout(() => {
    button.removeAttribute('data-checked')
    if (label && before) label.textContent = before
  }, 2000)
}

const markdown = new Map<string, Promise<string>>()

function onClick(e: MouseEvent) {
  const target = e.target as Element
  // a <details> menu (« Open ») closes when one clicks elsewhere
  for (const open of document.querySelectorAll<HTMLDetailsElement>('details[data-dismissable][open]'))
    if (!open.contains(target)) open.open = false

  const button = target.closest<HTMLElement>('[data-copy-code], [data-copy-anchor], [data-copy-markdown], [data-theme-toggle], [data-sidebar-toggle]')
  if (!button) return
  if (button.hasAttribute('data-copy-code')) {
    const code = button.closest('figure')?.querySelector('pre')?.textContent ?? ''
    void navigator.clipboard.writeText(code).then(() => copied(button))
  } else if (button.dataset.copyAnchor) {
    const url = new URL(window.location.href)
    url.hash = button.dataset.copyAnchor
    void navigator.clipboard.writeText(url.href).then(() => copied(button))
  } else if (button.dataset.copyMarkdown) {
    const url = button.dataset.copyMarkdown
    if (!markdown.has(url)) markdown.set(url, fetch(url).then((r) => (r.ok ? r.text() : Promise.reject(new Error(`${url}: ${r.status}`)))))
    // a ClipboardItem from a promise: Safari copies only within the click, before the fetch resolves
    void navigator.clipboard.write([new ClipboardItem({ 'text/plain': markdown.get(url)!.then((t) => new Blob([t], { type: 'text/plain' })) })]).then(() => copied(button))
  } else if (button.hasAttribute('data-theme-toggle')) {
    const dark = !document.documentElement.classList.contains('dark')
    document.documentElement.classList.toggle('dark', dark)
    document.documentElement.style.colorScheme = dark ? 'dark' : 'light'
    localStorage.setItem('theme', dark ? 'dark' : 'light')
  } else if (button.hasAttribute('data-sidebar-toggle')) {
    document.getElementById('nd-docs-layout')?.toggleAttribute('data-sidebar-collapsed')
  }
}

export function Interactions() {
  const { pathname } = useLocation()
  useEffect(() => {
    document.addEventListener('click', onClick)
    if (/Mac|iPhone|iPad/.test(navigator.platform)) for (const kbd of document.querySelectorAll('[data-mod-key]')) kbd.textContent = '⌘'
    return () => document.removeEventListener('click', onClick)
  }, [])
  // each page, the first and those a client navigation brings: the drawer and the menus close, ⌘ on a Mac
  useEffect(() => {
    for (const open of document.querySelectorAll<HTMLElement>('[popover]:popover-open')) open.hidePopover()
    for (const open of document.querySelectorAll<HTMLDetailsElement>('details[data-dismissable][open]')) open.open = false
    if (/Mac|iPhone|iPad/.test(navigator.platform)) for (const kbd of document.querySelectorAll('[data-mod-key]')) kbd.textContent = '⌘'
    // the open page's link in sight in the sidebar, which scrolls on its own (as fumadocs did): not the window
    const link = document.querySelector<HTMLElement>('#nd-sidebar [aria-current="page"]')
    const list = link?.closest<HTMLElement>('.overflow-y-auto')
    if (link && list) {
      const top = link.offsetTop - list.offsetTop
      if (top < list.scrollTop || top + link.offsetHeight > list.scrollTop + list.clientHeight)
        list.scrollTop = top - list.clientHeight / 2 + link.offsetHeight / 2
    }
  }, [pathname])
  return null
}
