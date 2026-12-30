import { configDefaults, defineConfig } from 'vitest/config'

// The engine's tests; the site (docs/) and the videos (video/) have their own, run in their folders.
// growfs off: it is in every box's bootstrap, which many tests read whole; test/growfs.test.ts turns it on.
export default defineConfig({ test: { env: { SPUNTO_FC_GUEST_GROWFS: '0' }, exclude: [...configDefaults.exclude, 'docs/**', 'video/**'] } })
