import boiler from '@spunto/boiler/vite'
import tailwind from '@tailwindcss/vite'
import { defineConfig, runnerImport, type Plugin } from 'vite'

// The design system ships TypeScript source: the server builds compile it instead of leaving it to Node. Base UI, which
// its docs search is made of, goes with it: left external it would load a React of its own, and a hook would find none.
const sources = ['@spunto/design-system', '@base-ui/react', '@base-ui/utils']

// The home (lib/home.ts) checked (lib/check-home.ts: both languages, every figure sourced, real links): an issue stops
// the build, the CI's too; the dev server shows it as a warning. lib/home.test.ts runs the same check.
function homeCheck(): Plugin {
  let checked = false
  return {
    name: 'home-check',
    async buildStart() {
      if (checked) return // once per build, not once per environment
      checked = true
      const { module } = await runnerImport<typeof import('./lib/check-home')>('./lib/check-home.ts', {
        root: import.meta.dirname,
        configFile: false,
        ssr: { noExternal: sources },
      })
      for (const i of module.homeIssues()) {
        const message = `lib/home.ts (${i.path}): ${i.message}`
        if (this.meta.watchMode === false) this.error(message)
        else this.warn(message)
      }
    },
  }
}

export default defineConfig({
  plugins: [
    homeCheck(),
    tailwind(),
    // `vite build` writes dist/, run by `boiler start` (../Dockerfile)
    boiler({ app: 'app.tsx' }),
  ],
  ssr: { noExternal: sources },
  environments: {
    rsc: { resolve: { noExternal: sources } },
    ssr: { resolve: { noExternal: sources } },
  },
})
