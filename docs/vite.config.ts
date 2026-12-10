import mdx from '@mdx-js/rollup'
import rehypeShiki from '@shikijs/rehype'
import boiler from '@spunto/boiler/vite'
import tailwind from '@tailwindcss/vite'
import { readdirSync, readFileSync } from 'node:fs'
import rehypeSlug from 'rehype-slug'
import remarkFrontmatter from 'remark-frontmatter'
import remarkGfm from 'remark-gfm'
import remarkMdxFrontmatter from 'remark-mdx-frontmatter'
import { defineConfig, runnerImport, type Plugin } from 'vite'
import { codeMeta, rehypeToc } from './lib/mdx-plugins.ts'
import { siteUrl } from './lib/shared.ts'

// The design system ships TypeScript source: the server builds compile it instead of leaving it to Node.
const sources = ['@spunto/design-system']

const content = new URL('./content/docs/', import.meta.url)
const mdxFiles = () => readdirSync(content, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.mdx'))

// The pages' markdown as text, for the search, llms.txt and each page's .md: `virtual:docs-sources` (a `?raw` import
// would go through MDX too).
function docsSources(): Plugin {
  const id = 'virtual:docs-sources'
  return {
    name: 'docs-sources',
    resolveId: (source) => (source === id ? `\0${id}` : undefined),
    load(resolved) {
      if (resolved !== `\0${id}`) return
      const files = mdxFiles()
      for (const f of files) this.addWatchFile(new URL(f, content).pathname)
      const map = Object.fromEntries(files.map((f) => [f.slice(0, -4), readFileSync(new URL(f, content), 'utf8')]))
      return `export default ${JSON.stringify(map)}`
    },
  }
}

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

// The dev server has no RUM: /o2/config answers 204 as nginx does without SPUNTO_RUM_* (lib/rum.ts), not a 404 in
// the console.
function noRum(): Plugin {
  return {
    name: 'no-rum',
    configureServer(server) {
      server.middlewares.use('/o2/config', (_req, res) => {
        res.statusCode = 204
        res.end()
      })
    },
  }
}

export default defineConfig({
  plugins: [
    {
      enforce: 'pre',
      ...mdx({
        remarkPlugins: [remarkGfm, remarkFrontmatter, remarkMdxFrontmatter],
        // Highlighted at build time, in both themes at once (CSS picks one): no highlighter reaches the browser.
        rehypePlugins: [
          rehypeSlug,
          rehypeToc,
          [
            rehypeShiki,
            { themes: { light: 'github-light', dark: 'github-dark' }, defaultColor: false, defaultLanguage: 'text', transformers: [codeMeta] },
          ],
        ],
      }),
    },
    docsSources(),
    homeCheck(),
    noRum(),
    tailwind(),
    boiler({
      app: 'app.tsx',
      // `vite build` also writes dist/static, the site as files (served by nginx: ../Dockerfile), rendered at the
      // site's address: what the pages point to there — each other, their .md, their og:image — is exported with them.
      export: { origin: siteUrl },
    }),
  ],
  // MDX and Shiki take their time: rolldown's table of the slow plugins says only that, at every build
  build: { rolldownOptions: { checks: { bundlerTimings: false } } },
  ssr: { noExternal: sources },
  environments: {
    rsc: { resolve: { noExternal: sources } },
    ssr: { resolve: { noExternal: sources } },
  },
})
