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

// The brand kit (the home) and the design system ship TypeScript source: the server builds compile them instead of
// leaving them to Node.
const sources = ['@spunto/brand-kit', '@spunto/design-system']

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

// The home (lib/home.ts) passed to the kit's check (`checkEdition`: every figure sourced, real modules): an error
// stops the build, the CI's too; the dev server shows it as a warning.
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
      for (const i of module.issues) {
        const message = `lib/home.ts${i.section ? ` (${i.section})` : ''}: ${i.message}`
        if (i.level === 'error' && this.meta.watchMode === false) this.error(message)
        else this.warn(message)
      }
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
    tailwind(),
    boiler({
      app: 'app.tsx',
      // `vite build` also writes dist/static, the site as files (served by nginx: ../Dockerfile). The links lead the
      // export to every page; each page's .md and Open Graph image are named here too — the image is only named by
      // its og:image, which Boiler 0.12 doesn't follow (`export: { origin }` would: spuntodotnet/boiler#34).
      export: {
        paths: () =>
          mdxFiles().flatMap((f) => {
            const slug = f.slice(0, -4).replace(/(^|\/)index$/, '')
            const doc = slug ? `/docs/${slug}` : '/docs'
            return [doc, `/llms.mdx${doc}.md`, `/og${doc}/image.png`]
          }),
      },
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
