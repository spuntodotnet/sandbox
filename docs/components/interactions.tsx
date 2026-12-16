'use client'

import { useEffect } from 'react'

// The theme toggle the server draws (components/theme-toggle.tsx), its click delegated from the document: one listener
// for every page, nothing hydrated per button. The docs' own buttons (search, copy) are the design system's.
function onClick(e: MouseEvent) {
  if (!(e.target as Element).closest('[data-theme-toggle]')) return
  const dark = !document.documentElement.classList.contains('dark')
  document.documentElement.classList.toggle('dark', dark)
  document.documentElement.style.colorScheme = dark ? 'dark' : 'light'
  localStorage.setItem('theme', dark ? 'dark' : 'light')
}

export function Interactions() {
  useEffect(() => {
    document.addEventListener('click', onClick)
    return () => document.removeEventListener('click', onClick)
  }, [])
  return null
}
