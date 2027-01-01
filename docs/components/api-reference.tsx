import { ApiOperation, type ApiOperationModel, CodeTabs, InlineMarkdown, MethodBadge } from '@spunto/design-system/developers'
import { type DocNode, type DocSnapshot } from '@spunto/boiler/docs'
import { DocsHeading, DocsLayout, DocsPageHeader, DocsPager, DocsProse, DocsToc } from '@spunto/design-system/docs'
import { highlightCode } from '@spunto/design-system/docs/highlight'
import { callsOf } from '../lib/api-examples'
import { hrefOf } from '../lib/docs'
import { api, document, operationHref, REFERENCE, type ReferencePage, referencePages, responseExamples } from '../lib/openapi'
import { Navigation, referenceParent } from './docs-page'
import { OpenGraph, SITE_IMAGE } from './open-graph'

// The API reference (/docs/api/reference): openapi.yaml drawn by the design system's `ApiOperation`, a page per tag, in
// the frame of the docs. No « try it » button: the daemon listens on a socket of the reader's own machine.

/** The daemon has no scopes: what the design system says there is how one is let in. */
const LABELS = { noScope: 'Unix socket: no token. TCP: a bearer token' }

type Tab = { id: string; label: string; language: string; code: string }
const coloured = (tabs: Tab[]) => Promise.all(tabs.map(async (t) => ({ ...t, html: await highlightCode(t.code, t.language) })))

/** The calls of an operation and what it answers, from the spec's examples: the first in sight, the others folded. */
async function Examples({ op }: { op: ApiOperationModel }) {
  const calls = await Promise.all(callsOf(document, op).map(async (c) => ({ ...c, tabs: await coloured(c.tabs) })))
  const answers = await coloured(
    responseExamples(document, op).map((e, i) => ({ id: `answer-${i}`, label: e.title ? `${e.status} · ${e.title}` : e.status, language: 'json', code: JSON.stringify(e.value, null, 2) })),
  )
  const name = `${op.method.toUpperCase()} ${op.path}`
  const [first, ...others] = calls
  return (
    <>
      {first && <CodeTabs tabs={first.tabs} title={first.title} label={`Example: ${name}`} className="my-0" />}
      {others.length > 0 && (
        <details className="mt-3">
          <summary className="cursor-pointer text-[13px] text-primary focus-visible:outline-2 focus-visible:outline-primary">
            {others.length === 1 ? 'Another example' : `${others.length} more examples`}: {others.map((c) => c.title?.toLowerCase()).filter(Boolean).join('; ')}
          </summary>
          {others.map((c, i) => (
            <CodeTabs key={i} tabs={c.tabs} title={c.title} label={`Example: ${name}, ${c.title ?? i + 2}`} className="my-3" />
          ))}
        </details>
      )}
      {/* a long one (the sizes, the host) scrolls in its frame: three screens of a phone otherwise */}
      {answers.length > 0 && <CodeTabs tabs={answers} title="Answer" label={`Answer: ${name}`} className="mb-0 mt-3 [&_[role=tabpanel]]:max-h-[30rem] [&_[role=tabpanel]]:overflow-y-auto" />}
    </>
  )
}

/** The contents: how to connect (the spec's own words), then every operation, by tag. */
function Contents() {
  return (
    <>
      <DocsProse>
        {api.info.description?.split('\n\n').map((p, i) => (
          <p key={i}>
            <InlineMarkdown>{p}</InlineMarkdown>
          </p>
        ))}
      </DocsProse>
      {api.tags.map((tag) => (
        <section key={tag.slug}>
          <DocsHeading id={tag.slug} description={tag.description}>
            <a href={`${REFERENCE}/${tag.slug}`} className="hover:text-primary">
              {tag.title}
            </a>
          </DocsHeading>
          <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border">
            {tag.operations.map((op) => (
              <li key={op.id}>
                <a href={operationHref(tag, op)} className="flex items-start gap-3 px-3.5 py-2.5 text-sm transition-colors hover:bg-muted/60">
                  <MethodBadge method={op.method} className="mt-px min-w-16 shrink-0" />
                  <span className="min-w-0">
                    <code className="block break-all font-mono text-[13px] text-foreground">{op.path}</code>
                    <span className="text-muted-foreground">{op.summary}</span>
                  </span>
                </a>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </>
  )
}

const pagerLink = (p?: ReferencePage) => p && { label: p.title, href: p.path, kicker: p.tag ? 'API reference' : undefined }
const docLink = (p?: DocNode) => p && { label: p.title, href: hrefOf(p) }

/** A page of the reference, in the docs' frame. `docs` is null while the CMS has not answered: the reference alone. */
export function ApiReferencePage({ page, docs }: { page: ReferencePage; docs: DocSnapshot | null }) {
  const { tag } = page
  const tree = docs?.tree ?? []
  const parent = referenceParent(tree)
  const at = referencePages.indexOf(page)
  const toc = tag ? tag.operations.map((op) => ({ id: op.id, text: op.summary ?? op.path, level: 2 })) : api.tags.map((t) => ({ id: t.slug, text: t.title, level: 2 }))
  return (
    <DocsLayout drawerLabel={tag ? `${tag.title} API` : page.title} nav={<Navigation tree={tree} current={page.path} />} toc={toc.length > 1 ? <DocsToc headings={toc} label="On this page" /> : undefined}>
      <OpenGraph path={page.path} locale="en" image={SITE_IMAGE.en} />
      <DocsPageHeader
        title={page.title}
        lead={tag ? tag.description : 'Every operation of the daemon, from its OpenAPI spec.'}
        breadcrumbs={[...(parent ? [{ label: parent.title, href: hrefOf(parent) }] : []), ...(tag ? [{ label: 'API reference', href: referencePages[0]!.path }] : [])]}
        actions={
          <>
            <a href="/openapi.yaml" download>
              openapi.yaml
            </a>
            <a href="/openapi.json" download>
              openapi.json
            </a>
          </>
        }
      />
      {tag ? (
        tag.operations.map((op) => (
          <ApiOperation key={op.id} operation={op} headingLevel={2} examples={false} labels={LABELS}>
            <Examples op={op} />
          </ApiOperation>
        ))
      ) : (
        <Contents />
      )}
      <DocsPager prev={pagerLink(referencePages[at - 1]) ?? docLink(parent)} next={pagerLink(referencePages[at + 1])} labels={{ previous: 'Previous', next: 'Next' }} />
    </DocsLayout>
  )
}
