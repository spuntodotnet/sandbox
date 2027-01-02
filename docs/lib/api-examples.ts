// The calls shown under each operation: curl on the unix socket, and the TypeScript SDK. The values are the spec's own
// examples; where it has none, there is no call. lib/openapi.test.ts typechecks every SDK call against src/client.
import { type ApiOperationModel, type OpenApiDocument, requestSnippets } from '@spunto/design-system/developers'
import { api, type ExampleValue, requestExamples } from './openapi'

const SOCKET = '/run/spunto-sandbox.sock'

/** A JSON value as one writes it in TypeScript: no quotes around the keys that need none. */
const literal = (v: unknown) => JSON.stringify(v, null, 2).replace(/^(\s*)"([A-Za-z_$][\w$]*)":/gm, '$1$2:')
const q = (v: unknown) => JSON.stringify(v)

type Call = { params: Record<string, string>; body: Record<string, unknown> }
type Sdk = { imports?: string[]; lines: (c: Call) => string[] }

const box = (lines: (c: Call) => string[]): Sdk => ({ lines: (c) => [`const box = await Sandbox.get(${q(c.params.id)})`, ...lines(c)] })
const snapshot = (lines: (c: Call) => string[]): Sdk => ({ imports: ['snapshots'], lines })

/** The SDK's method for an operation. The ones it has none for go through its `call`. */
const SDK: Record<string, Sdk> = {
  'GET /v1/sandboxes': { lines: () => ['const boxes = await Sandbox.list()'] },
  'POST /v1/sandboxes': { lines: ({ body }) => [`const box = await Sandbox.create(${literal(body)})`] },
  'GET /v1/sandboxes/{id}': box(() => ['console.log(box.state)']),
  'DELETE /v1/sandboxes/{id}': box(() => ['await box.destroy()']),
  'POST /v1/sandboxes/{id}/pause': box(() => ['await box.pause()']),
  'POST /v1/sandboxes/{id}/resume': box(() => ['await box.resume()']),
  'POST /v1/sandboxes/{id}/start': box(() => ['await box.start()']),
  'POST /v1/sandboxes/{id}/stop': box(() => ['await box.stop()']),
  'POST /v1/sandboxes/{id}/restart': box(({ body }) => [body.dryRun ? `const { restarting } = await box.restart(${literal(body)})` : `await box.restart(${literal(body)})`]),
  'POST /v1/sandboxes/{id}/update': box(({ body }) => [body.dryRun ? `const { restarting, pending } = await box.update(${literal(body)})` : `await box.update(${literal(body)})`]),
  'POST /v1/sandboxes/{id}/fork': box(({ body }) => [`const copy = await box.fork(${literal(body)})`]),
  'POST /v1/sandboxes/{id}/snapshots': box(({ body }) => [`const snapshot = await box.snapshot(${literal(body)})`]),
  'POST /v1/sandboxes/{id}/exec': box(({ body: { cmd, detach, ...opts } }) => {
    const args = `${q(cmd)}${Object.keys(opts).length ? `, ${literal(opts)}` : ''}`
    return [detach ? `const { pid, log } = await box.background(${args})` : `const { exitCode, stdout } = await box.exec(${args})`]
  }),
  'POST /v1/sandboxes/{id}/attach': box(() => ['const shell = await box.spawn("bash -l", { tty: { rows: 40, cols: 120 } })', 'shell.on("stdout", (bytes) => process.stdout.write(bytes))', 'shell.write("ls\\n")']),
  'GET /v1/sandboxes/{id}/files': box(({ params }) => [`const bytes = await box.files.read(${q(params.path)})`]),
  'PUT /v1/sandboxes/{id}/files': box(({ params }) => [`await box.files.write(${q(params.path)}, "its content")`]),
  'POST /v1/sandboxes/{id}/grow': box(({ body }) => [`const { disks } = await box.grow(${literal(body)})`]),
  'GET /v1/sandboxes/{id}/logs': box(() => ['console.log(await box.logs())']),
  'GET /v1/sandboxes/{id}/usage': box(() => ['const usage = await box.usage()']),
  'GET /v1/snapshots': snapshot(() => ['const all = await snapshots.list()']),
  'GET /v1/snapshots/{id}': snapshot(({ params }) => [`const snapshot = await snapshots.get(${q(params.id)})`]),
  'POST /v1/snapshots/{id}/export': snapshot(({ params, body }) => [`const { manifest } = await snapshots.export(${q(params.id)}, ${literal(body.targets)})`]),
  'GET /v1/snapshots/{id}/export': snapshot(({ params }) => [`const { state, disks } = await snapshots.exportStatus(${q(params.id)})`]),
  'POST /v1/snapshots/import': snapshot(({ body }) => [`const snapshot = await snapshots.import(${literal(body)})`]),
  'DELETE /v1/snapshots/{id}': snapshot(({ params }) => [`await snapshots.delete(${q(params.id)})`]),
}
export const sdkOperations = Object.keys(SDK)

const keyOf = (op: ApiOperationModel) => `${op.method.toUpperCase()} ${op.path}`

/** The values of the parameters an address needs, from the spec: the parameter's example, else the `id` its GET answers with. */
function paramsOf(op: ApiOperationModel): Record<string, string> {
  const answered = api.operations.find((o) => o.path === op.path && o.method === 'get')?.responses.find((r) => r.status === '200')?.schema?.properties
  return Object.fromEntries(
    [...op.parameters.path, ...op.parameters.query.filter((p) => p.required)].map((p) => [
      p.name,
      String(p.example ?? answered?.find((a) => a.name === p.name)?.schema.example ?? `<${p.name}>`),
    ]),
  )
}

function curl(op: ApiOperationModel, params: Record<string, string>, body: unknown): string {
  const query = op.parameters.query.filter((p) => p.required).map((p) => `${p.name}=${encodeURIComponent(params[p.name]!).replaceAll('%2F', '/')}`)
  const path = op.path.replace(/\{(\w+)\}/g, (_, name: string) => params[name]!)
  const server = api.servers[0]?.url.replace(/\/+$/, '') ?? ''
  const [made] = requestSnippets({ method: op.method, url: `${server}${path}${query.length ? `?${query.join('&')}` : ''}`, body, bearer: false })
  // a file's bytes: whatever the body is, sent as it is
  const file = op.requestBody && !op.requestBody.contentType.includes('json') ? ` \\\n  -H 'Content-Type: ${op.requestBody.contentType}' \\\n  --data-binary @<file>` : ''
  return made!.code.replace(/^curl /, `curl --unix-socket ${SOCKET} `) + file
}

function typescript(op: ApiOperationModel, call: Call): string {
  const known = SDK[keyOf(op)]
  if (known) return [`import { ${known.imports?.join(', ') ?? 'Sandbox'} } from "@spunto/sandbox"`, '', ...known.lines(call)].join('\n')
  const path = op.path.replace(/\{(\w+)\}/g, (_, name: string) => call.params[name]!)
  const body = op.requestBody ? `, ${literal(call.body)}` : ''
  return `import { SandboxClient } from "@spunto/sandbox"\n\nconst answer = await new SandboxClient().call(${q(op.method.toUpperCase())}, ${q(path)}${body})`
}

export type OperationCall = { title?: string; tabs: { id: string; label: string; language: string; code: string }[] }

/** An operation's calls: one per example of its body, one for an operation without a JSON body. */
export function callsOf(doc: OpenApiDocument, op: ApiOperationModel): OperationCall[] {
  const json = op.requestBody?.contentType.includes('json')
  const values: ExampleValue[] = json ? requestExamples(doc, op) : [{ value: undefined }]
  const params = paramsOf(op)
  // an upgraded connection carries frames: nothing curl can speak
  const upgrade = op.responses.some((r) => r.status === '101')
  return values.map(({ title, value }) => ({
    title,
    tabs: [
      ...(upgrade ? [] : [{ id: 'curl', label: 'curl', language: 'bash', code: curl(op, params, value) }]),
      { id: 'typescript', label: 'TypeScript', language: 'typescript', code: typescript(op, { params, body: (value ?? {}) as Record<string, unknown> }) },
    ],
  }))
}
