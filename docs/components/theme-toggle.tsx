import { Moon, Sun } from 'lucide-react'

/** Light and dark: the active one drawn by CSS alone (`.dark`), the click handled by components/interactions.tsx. */
export function ThemeToggle({ className = '' }: { className?: string }) {
  return (
    <button type="button" data-theme-toggle aria-label="Toggle Theme" className={`inline-flex items-center border p-1 overflow-hidden px-1 py-0 *:rounded-md ${className}`}>
      <Sun fill="currentColor" className="size-6.5 p-1.5 text-muted-foreground not-dark:bg-accent not-dark:text-accent-foreground" />
      <Moon fill="currentColor" className="size-6.5 p-1.5 text-muted-foreground dark:bg-accent dark:text-accent-foreground" />
    </button>
  )
}
