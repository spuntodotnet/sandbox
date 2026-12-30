// The RUM's relay (lib/server.ts): what it hands to Spunto Cloud's gate, and nothing else.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { server } from './server'

const gate = vi.fn(async (_url: string, _init: { headers: Record<string, string> }) => new Response('', { status: 202 }))

beforeEach(() => {
  gate.mockClear()
  vi.stubGlobal('fetch', gate)
  vi.stubEnv('SPUNTO_RUM_SITE', 'gate.test')
  vi.stubEnv('SPUNTO_RUM_CLIENT_TOKEN', 'scr_test')
  vi.stubEnv('SPUNTO_RUM_APPLICATION_ID', 'spunto-sandbox/site')
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

const send = async (headers: Record<string, string>) => {
  const res = await server.request('/o2/rum/v1/default/rum?a=1', { method: 'POST', body: '{}', headers: { 'content-type': 'text/plain', origin: 'https://sandbox.spunto.net', ...headers } })
  expect(res.status).toBe(202)
  return gate.mock.calls[0]!
}

it("sends the visitor's address, not their cookies nor an X-Forwarded-For of theirs", async () => {
  const [url, { headers }] = await send({ 'x-client-ip': '203.0.113.7', 'x-forwarded-for': '198.51.100.1', 'x-real-ip': '198.51.100.1', cookie: 'a=b', authorization: 'Bearer x' })
  expect(url).toBe('https://gate.test/rum/v1/default/rum?a=1')
  expect(headers).toEqual({ 'content-type': 'text/plain', origin: 'https://sandbox.spunto.net', 'x-client-ip': '203.0.113.7' })
})

it('makes up nothing without X-Client-IP', async () => {
  const [, { headers }] = await send({ 'x-forwarded-for': '198.51.100.1' })
  expect(headers).toEqual({ 'content-type': 'text/plain', origin: 'https://sandbox.spunto.net' })
})
