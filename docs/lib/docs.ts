// The docs: written in Spunto CMS (the list « Doc Sandbox », docs-config.ts), read by `@spunto/boiler/docs` at startup
// and every 5 minutes: publishing a page in the CMS is enough, no deploy. Without a CMS key (a worker, the CI, the
// tests, the built image) the site serves the snapshot committed in content/docs.json (`npm run docs:snapshot` writes
// it): it starts anywhere, and its tests never depend on the CMS. `DOCS_SOURCE=snapshot` serves it even with a key.
import { createDocs, type DocPage, type DocSnapshot, docDescription, docHref, type SourcePage, spuntoCms, staticSource } from '@spunto/boiler/docs'
import snapshot from '../content/docs.json'
import { withDiagrams } from './diagram'
import { CMS_COLLECTION, CMS_URL, CMS_WORKSPACE } from './docs-config'

const apiKey = process.env.CMS_API_KEY
const fromCms = !!apiKey && process.env.DOCS_SOURCE !== 'snapshot'

// said once, at startup: a production without its key serves the docs of the commit, not the CMS's
if (!fromCms) console.info('[docs] no CMS_API_KEY (or DOCS_SOURCE=snapshot): serving the snapshot content/docs.json')

const source = fromCms
  ? spuntoCms({ workspace: CMS_WORKSPACE, collection: CMS_COLLECTION, apiKey, url: CMS_URL })
  : staticSource(
      snapshot.pages as unknown as SourcePage[],
      Object.fromEntries(Object.entries(snapshot.files as Record<string, { type: string; base64: string }>).map(([id, f]) => [id, { type: f.type, body: Buffer.from(f.base64, 'base64') }])),
    )

// the CMS's whiteboards, as blocks Boiler hands to the page (lib/diagram.ts)
export const docs = createDocs({ source: { ...source, pages: async () => withDiagrams(await source.pages()) } })

export const DOCS_BASE = '/docs'

/** Where a page is served: `/docs` for the introduction, `/docs/<slug>` otherwise. */
export const hrefOf = (page: { slug: string }) => docHref(DOCS_BASE, page)

/** The pages, in the tree's order. */
export const pagesOf = (s: DocSnapshot) => [...s.pages.values()]

/** A page's description: the CMS's, else the beginning of its text. */
export const descriptionOf = (page: DocPage) => docDescription(page)
