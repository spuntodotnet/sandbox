import { configDefaults, defineConfig } from 'vitest/config'

// The engine's tests; the site (docs/) and the videos (video/) have their own, run in their folders.
export default defineConfig({ test: { exclude: [...configDefaults.exclude, 'docs/**', 'video/**'] } })
