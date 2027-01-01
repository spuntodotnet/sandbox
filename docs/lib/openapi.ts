// The API's spec (openapi.yaml, at the root of the repository), read at build time: the reference follows it, nothing of
// an operation is written here. `prepare` gives the design system's reader what it does not do itself.
import { type ApiOperationModel, type ApiTag, type OpenApiDocument, parseOpenApi } from '@spunto/design-system/developers'
import spec from '../../openapi.yaml'

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)

/** What a `$ref` of the document names (`#/components/…`), or the value itself. */
function deref(doc: OpenApiDocument, v: unknown): unknown {
  if (!isObj(v) || typeof v.$ref !== 'string') return v
  return v.$ref
    .slice(2)
    .split('/')
    .reduce<unknown>((at, key) => (isObj(at) ? at[key.replaceAll('~1', '/').replaceAll('~0', '~')] : undefined), doc)
}

/** A YAML block's lines are cut at the editor's width: one line per paragraph. */
const reflow = (s: string) => s.trim().split(/\n{2,}/).map((p) => p.replace(/\s*\n\s*/g, ' ')).join('\n\n')

/** `anyOf: [{ required: [image] }, { required: [from] }]` is no choice of types, but a rule: said in words. */
function needs(v: Obj): Obj {
  const { anyOf, ...own } = v
  if (!Array.isArray(anyOf) || !anyOf.every((a) => isObj(a) && Object.keys(a).join() === 'required' && Array.isArray(a.required))) return v
  const rule = `Needs ${anyOf.map((a: { required: string[] }) => a.required.map((r) => `\`${r}\``).join(' and ')).join(' or ')}.`
  return { ...own, description: [own.description, rule].filter(Boolean).join(' ') }
}

/**
 * The document as the design system reads it whole: a description beside a `$ref` kept (3.1 allows it), `allOf`
 * merged however deep, a property's default and « one of these fields » said in the description, prose in paragraphs.
 */
export function prepare(doc: OpenApiDocument): OpenApiDocument {
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk)
    if (!isObj(v)) return v
    const { $ref, allOf, ...own } = needs(v)
    const isSchemaRef = typeof $ref === 'string' && $ref.startsWith('#/components/schemas/')
    const parts = [...(isSchemaRef && Object.keys(own).length ? [{ $ref }] : []), ...(Array.isArray(allOf) ? allOf : [])]
    const out: Obj = {}
    for (const [key, value] of Object.entries(parts.length || typeof $ref !== 'string' ? own : v)) {
      if (key === 'example' || key === 'examples' || key === 'default') out[key] = value
      else if (key === 'properties' && isObj(value)) out[key] = Object.fromEntries(Object.entries(value).map(([name, p]) => [name, withDefault(walk(p))]))
      else if (key === 'description' && typeof value === 'string') out[key] = reflow(value)
      // a title, a contents entry: plain text
      else if (key === 'summary' && typeof value === 'string') out[key] = value.replaceAll('`', '')
      else out[key] = walk(value)
    }
    if (!parts.length) return out
    const from = parts.map((p) => walk(deref(doc, p))).filter(isObj)
    const properties = Object.assign({}, ...[...from, out].map((p) => p.properties))
    const required = [...from, out].flatMap((p) => (Array.isArray(p.required) ? p.required : []))
    return Object.assign({}, ...from, out, Object.keys(properties).length && { properties }, required.length && { required: [...new Set(required)] })
  }
  const withDefault = (p: unknown) =>
    isObj(p) && p.default !== undefined ? { ...p, description: [p.description, `Default: \`${JSON.stringify(p.default).replace(/^"(.*)"$/, '$1')}\`.`].filter(Boolean).join(' — ') } : p
  return walk(doc) as OpenApiDocument
}

/** The spec as it is written: what /openapi.json serves. */
export const document = spec

/** The reference's model: every operation, by tag. */
export const readApi = (doc: OpenApiDocument) => parseOpenApi(prepare(doc))
export const api = readApi(document)

export type ExampleValue = { title?: string; value: unknown }

/** The examples the spec gives for a JSON content; none when it has none: one made from the schema would be invented. */
function examplesOf(doc: OpenApiDocument, holder: unknown): ExampleValue[] {
  const held = deref(doc, holder)
  const content = isObj(held) && isObj(held.content) ? held.content['application/json'] : undefined
  if (!isObj(content)) return []
  if (content.example !== undefined) return [{ value: content.example }]
  return Object.values(isObj(content.examples) ? content.examples : {})
    .map((e) => deref(doc, e))
    .filter(isObj)
    .map((e) => ({ title: typeof e.summary === 'string' ? e.summary.replaceAll('`', '') : undefined, value: e.value }))
}

const rawOf = (doc: OpenApiDocument, op: ApiOperationModel): Obj => (doc.paths?.[op.path]?.[op.method] as Obj | undefined) ?? {}
export const requestExamples = (doc: OpenApiDocument, op: ApiOperationModel) => examplesOf(doc, rawOf(doc, op).requestBody)
export const responseExamples = (doc: OpenApiDocument, op: ApiOperationModel) =>
  op.responses
    .filter((r) => r.status.startsWith('2'))
    .flatMap((r) => examplesOf(doc, (rawOf(doc, op).responses as Obj)[r.status]).map((e) => ({ ...e, status: r.status })))

/* ─── The pages ───────────────────────────────────────────────────────────── */

/** Under « REST API » (/docs/api), the page of the CMS that says how to connect. */
export const REFERENCE = '/docs/api/reference'

export type ReferencePage = { path: string; title: string; description: string; tag?: ApiTag }

const count = (n: number) => `${n} operation${n === 1 ? '' : 's'}`

/** The contents, then a page per tag of the spec. */
export const referencePages: ReferencePage[] = [
  { path: REFERENCE, title: 'API reference', description: `Every operation of the REST API of Spunto Sandbox: ${count(api.operations.length)}, with their parameters, fields, answers and errors.` },
  ...api.tags.map((tag) => ({
    path: `${REFERENCE}/${tag.slug}`,
    title: tag.title,
    description: `${tag.description ? `${tag.description}. ` : ''}${count(tag.operations.length)}: ${tag.operations.map((o) => `${o.method.toUpperCase()} ${o.path}`).join(', ')}.`,
    tag,
  })),
]

/** An operation's own address. */
export const operationHref = (tag: ApiTag, op: ApiOperationModel) => `${REFERENCE}/${tag.slug}#${op.id}`

/** The operations holding every word of a search, those whose title or address holds them all first (`strong`). */
export function searchOperations(query: string) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (!words.length) return []
  const holds = (text: string) => words.every((w) => text.toLowerCase().includes(w))
  return api.tags
    .flatMap((tag) =>
      tag.operations.map((op) => {
        const head = `${op.summary} ${op.method} ${op.path} ${op.operationId ?? ''}`
        const fields = [...Object.values(op.parameters).flat(), ...(op.requestBody?.schema?.properties ?? [])].map((p) => p.name)
        return { tag, op, strong: holds(head), found: holds(`${head} ${tag.title} ${op.description ?? ''} ${fields.join(' ')}`) }
      }),
    )
    .filter((h) => h.found)
    .sort((a, b) => Number(b.strong) - Number(a.strong))
    .map(({ tag, op, strong }) => ({ strong, href: operationHref(tag, op), title: op.summary ?? op.path, icon: null, excerpt: `${op.method.toUpperCase()} ${op.path}`, anchor: op.id }))
}
