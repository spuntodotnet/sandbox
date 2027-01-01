// What the site serves of the repository's root (lib/server.ts). Not in the image's build, which only has docs/.
import { existsSync, readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { server } from './server'

it.each([
  ['install.sh', 'text/x-shellscript; charset=utf-8', null],
  ['openapi.yaml', 'application/yaml; charset=utf-8', '*'],
])('serves %s as it is', async (name, type, origin) => {
  if (!existsSync(`../${name}`)) return
  const res = await server.request(`/${name}`)
  expect(res.status).toBe(200)
  expect(res.headers.get('content-type')).toBe(type)
  expect(res.headers.get('access-control-allow-origin')).toBe(origin)
  expect(await res.text()).toBe(readFileSync(`../${name}`, 'utf8'))
})
