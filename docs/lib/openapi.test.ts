// The API reference: the spec read whole (`prepare`), nothing shown that it does not say, every SDK call one that
// src/client takes, and the pages served with their links, their search and their markdown.
import { existsSync } from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { callsOf, sdkOperations } from './api-examples'
import { referenceMarkdown } from './api-markdown'
import { built, get, site } from './built-site'
import { api, document, operationHref, readApi, referencePages, requestExamples, responseExamples, searchOperations } from './openapi'

const spec = {
  openapi: '3.1.0',
  servers: [{ url: 'http://sbx' }],
  paths: {
    '/v1/things': {
      post: {
        tags: ['Things'],
        summary: 'Make one, with `size`',
        description: 'A line cut\nby the editor.\n\nAnother paragraph.\n',
        requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/New' } } } },
        responses: { 200: { description: 'ok', content: { 'application/json': { schema: { $ref: '#/components/schemas/Copied' } } } } },
      },
    },
  },
  components: {
    schemas: {
      Size: { type: 'string', enum: ['small', 'large'] },
      New: { type: 'object', anyOf: [{ required: ['size'] }, { required: ['wait'] }], properties: { size: { $ref: '#/components/schemas/Size', description: 'Its own words' }, wait: { type: 'boolean', default: true, description: 'Wait' } } },
      Thing: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
      Timed: { allOf: [{ $ref: '#/components/schemas/Thing' }], required: ['tookMs'], properties: { tookMs: { type: 'integer' } } },
      Copied: { allOf: [{ $ref: '#/components/schemas/Timed' }], properties: { pauseMs: { type: 'integer' } } },
    },
  },
}

describe('the spec, read', () => {
  const [op] = readApi(spec).operations
  it('keeps the words beside a $ref, says defaults, merges allOf of allOf, puts prose in paragraphs', () => {
    expect(op!.summary).toBe('Make one, with size')
    expect(op!.description).toBe('A line cut by the editor.\n\nAnother paragraph.')
    expect(op!.requestBody!.schema).toMatchObject({ name: 'New', description: 'Needs `size` or `wait`.' })
    expect(op!.requestBody!.schema!.variants).toBeUndefined()
    const [size, wait] = op!.requestBody!.schema!.properties!
    expect(size!.schema).toMatchObject({ description: 'Its own words', enum: ['small', 'large'] })
    expect(wait!.schema.description).toBe('Wait — Default: `true`.')
    expect(op!.responses[0]!.schema!.properties!.map((p) => [p.name, p.required])).toEqual([['id', true], ['tookMs', true], ['pauseMs', false]])
  })
  it('makes no example up: none in the spec, none shown', () => {
    expect(requestExamples(spec, op!)).toEqual([])
    expect(responseExamples(spec, op!)).toEqual([])
    expect(callsOf(spec, op!)).toEqual([])
  })
  it('has every operation of openapi.yaml, each with an address of its own', () => {
    const written = Object.values(document.paths ?? {}).flatMap((p) => Object.keys(p ?? {}).filter((m) => ['get', 'put', 'post', 'delete', 'patch'].includes(m)))
    expect(api.operations).toHaveLength(written.length)
    const hrefs = api.tags.flatMap((t) => t.operations.map((o) => operationHref(t, o)))
    expect(new Set(hrefs).size).toBe(written.length)
  })
})

describe('the calls', () => {
  it('has SDK calls for operations of the spec only', () => {
    const known = api.operations.map((o) => `${o.method.toUpperCase()} ${o.path}`)
    expect(sdkOperations.filter((k) => !known.includes(k))).toEqual([])
  })
  // not in the image's build, which only has docs/
  const client = path.resolve('../src/client/index.ts')
  it.skipIf(!existsSync(client))('writes SDK calls that src/client takes', () => {
    const files = new Map(api.operations.flatMap((op) => callsOf(document, op).map((c, i) => [path.resolve(`__example-${op.id}-${i}.ts`), c.tabs.find((t) => t.id === 'typescript')!.code] as const)))
    expect(files.size).toBeGreaterThan(15)
    const options: ts.CompilerOptions = {
      noEmit: true, strict: true, skipLibCheck: true, target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
      types: ['node'], paths: { '@spunto/sandbox': [client] },
    }
    const host = ts.createCompilerHost(options)
    const { fileExists, readFile, getSourceFile } = host
    host.fileExists = (f) => files.has(f) || fileExists(f)
    host.readFile = (f) => files.get(f) ?? readFile(f)
    host.getSourceFile = (f, v, ...rest) => (files.has(f) ? ts.createSourceFile(f, files.get(f)!, v) : getSourceFile(f, v, ...rest))
    const program = ts.createProgram([...files.keys()], options, host)
    const issues = [...files.keys()].flatMap((f) => {
      const source = program.getSourceFile(f)
      return [...program.getSyntacticDiagnostics(source), ...program.getSemanticDiagnostics(source)].map((d) => `${path.basename(f)}: ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`)
    })
    expect(issues).toEqual([])
  }, 60_000)
})

describe('the search', () => {
  it('finds an operation by its path, its title or a field, those named first', () => {
    expect(searchOperations('/fork')[0]).toMatchObject({ excerpt: 'POST /v1/sandboxes/{id}/fork', strong: true })
    expect(searchOperations('registryAuth').map((h) => h.excerpt)).toContain('POST /v1/sandboxes')
    expect(searchOperations('  ')).toEqual([])
    expect(searchOperations('no-such-word')).toEqual([])
  })
})

describe.skipIf(!built)('the pages, served', () => {
  const html = (p: string) => site.get(`${p.slice(1)}.html`) ?? ''
  it.each(referencePages)('$path: its operations, the menu, the spec to download', (page) => {
    const text = html(page.path)
    for (const op of page.tag?.operations ?? []) expect(text).toContain(`id="${op.id}"`)
    for (const p of referencePages) expect(text, `${p.path} in the menu`).toContain(`href="${p.path}"`)
    expect(text).toContain('href="/openapi.yaml"')
    expect(text).toContain('href="/docs/api"')
  })
  it('links the contents to each operation, and « REST API » to the contents', () => {
    for (const t of api.tags) for (const op of t.operations) expect(html(referencePages[0]!.path)).toContain(`href="${operationHref(t, op)}"`)
    expect(html('/docs/api')).toContain(`href="${referencePages[0]!.path}"`)
  })
  it('serves the spec as JSON, the search, llms.txt and the markdown', () => {
    expect(JSON.parse(get('/openapi.json'))).toEqual(JSON.parse(JSON.stringify(document)))
    const hits = JSON.parse(get('/docs/_search?q=snapshots')).hits.map((h: { href: string }) => h.href)
    expect(hits).toContain('/docs/concepts/snapshots-and-forks')
    expect(hits.some((h: string) => h.startsWith('/docs/api/reference/'))).toBe(true)
    for (const p of referencePages) {
      expect(get('/llms.txt')).toContain(`/llms.mdx${p.path}.md`)
      expect(get(`/llms.mdx${p.path}.md`)).toContain(referenceMarkdown(p))
    }
  })
})
