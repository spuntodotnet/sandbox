import boiler from '@spunto/boiler/vite'
import tailwind from '@tailwindcss/vite'
import { readFileSync } from 'node:fs'
import { defineConfig, runnerImport, type Plugin } from 'vite'
import { parse } from 'yaml'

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

// openapi.yaml (the repository's root), parsed here: the API reference is made of it (lib/openapi.ts), no YAML at runtime.
function openapi(): Plugin {
  return {
    name: 'openapi',
    load(id) {
      if (!id.endsWith('/openapi.yaml')) return
      this.addWatchFile(id)
      return { code: `export default ${JSON.stringify(parse(readFileSync(id, 'utf8')))}`, moduleType: 'js' }
    },
  }
}

export default defineConfig({
  plugins: [
    homeCheck(),
    openapi(),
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
