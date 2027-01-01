// The reference as markdown, for llms.txt, llms-full.txt and each page's .md (the CMS's pages are in llms.ts).
import { type ApiOperationModel, type ApiParameter, schemaTypeLabel, type SchemaNode } from '@spunto/design-system/developers'
import { callsOf } from './api-examples'
import { api, document, operationHref, type ReferencePage, responseExamples } from './openapi'
import { siteUrl } from './shared'

const oneOf = (values?: unknown[]) => (values?.length ? `One of ${values.map((v) => `\`${v}\``).join(', ')}.` : '')
const line = (name: string, notes: (string | false | undefined)[], texts: (string | undefined)[], depth = 0) => {
  const text = texts.filter((t) => !!t).map((t, i, all) => (i < all.length - 1 && !/[.!?]$/.test(t!.trim()) ? `${t}.` : t)).join(' ').replace(/\s*\n\s*/g, ' ')
  return `${'  '.repeat(depth)}- \`${name}\` (${notes.filter(Boolean).join(', ')})${text ? `: ${text}` : ''}`
}

function fields(schema: SchemaNode | undefined, depth = 0): string[] {
  const properties = schema?.properties ?? schema?.items?.properties ?? []
  return properties.flatMap(({ name, required, schema: s }) => [
    line(name, [schemaTypeLabel(s), s.nullable && 'nullable', required && 'required'], [s.description, oneOf(s.enum)], depth),
    ...(depth < 3 ? fields(s, depth + 1) : []),
  ])
}

const parameter = (p: ApiParameter) =>
  line(p.name, [p.in, p.type, p.required && 'required'], [p.description, oneOf(p.enum), p.default !== undefined ? `Default: \`${p.default}\`.` : ''])

const fence = (language: string, code: string) => `\`\`\`${language}\n${code}\n\`\`\``

function operation(op: ApiOperationModel): string {
  const parameters = Object.values(op.parameters).flat().map(parameter)
  const ok = op.responses.filter((r) => /^[12]/.test(r.status))
  return [
    `## ${op.summary ?? op.path}`,
    `\`${op.method.toUpperCase()} ${op.path}\``,
    op.description,
    parameters.length && `### Parameters\n\n${parameters.join('\n')}`,
    op.requestBody && [`### Request body (${op.requestBody.contentType}${op.requestBody.required ? ', required' : ''})`, op.requestBody.description, fields(op.requestBody.schema).join('\n')].filter(Boolean).join('\n\n'),
    `### Responses\n\n${op.responses.map((r) => `- \`${r.status}\`: ${[r.description?.replace(/\s*\n\s*/g, ' '), r.schema && `(${schemaTypeLabel(r.schema)})`].filter(Boolean).join(' ')}`).join('\n')}`,
    ...ok.map((r) => fields(r.schema).length > 0 && `Fields of the \`${r.status}\`:\n\n${fields(r.schema).join('\n')}`),
    ...callsOf(document, op).flatMap((c) => c.tabs.map((t) => `${c.title ? `${c.title}:\n\n` : ''}${fence(t.language, t.code)}`)),
    ...responseExamples(document, op).map((e) => `Answers \`${e.status}\`${e.title ? ` (${e.title})` : ''}:\n\n${fence('json', JSON.stringify(e.value, null, 2))}`),
  ]
    .filter(Boolean)
    .join('\n\n')
}

/** A page of the reference, its body as markdown. */
export function referenceMarkdown(page: ReferencePage): string {
  if (page.tag) return [page.tag.description, ...page.tag.operations.map(operation)].filter(Boolean).join('\n\n')
  return [
    api.info.description,
    `The spec: [openapi.yaml](${siteUrl}/openapi.yaml), [openapi.json](${siteUrl}/openapi.json).`,
    ...api.tags.map((t) => `## ${t.title}\n\n${t.operations.map((op) => `- [\`${op.method.toUpperCase()} ${op.path}\`](${siteUrl}${operationHref(t, op)}): ${op.summary}`).join('\n')}`),
  ]
    .filter(Boolean)
    .join('\n\n')
}
