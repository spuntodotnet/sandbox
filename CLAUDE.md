# Spunto Sandbox

Firecracker microVMs on a Linux machine of one's own: the engine of Spunto Cloud (extracted from
`coderhammer/spunto`, `apps/runtime-apps/src/providers/firecracker.ts`, on 2026-11-24), with a daemon
(`spunto-sandboxd`), a CLI (`sbx`), a TypeScript SDK (`@spunto/sandbox`) and a guest agent (Go).
README.md says what is where.

## Rules

- **Spunto consumes `src/engine` by version** (a release tarball vendored in its `apps/runtime-apps`):
  the engine's operations, its env variables (`SPUNTO_FC_*`), its paths (`/opt/spunto-fc`,
  `/var/lib/spunto-fc`, `<pool>/spunto`), its unit names (`spunto-fc-<handle>`) and its MMDS layout
  are what running machines hold. Never rename them; add, don't change.
- **The guest's init and the unpacker's are baked into every image's disk** (`imageIdOf`): a byte
  changed makes every machine unpack every image again. A test pins their hash: update it on purpose,
  and say so in the release notes.
- What the standalone product needs from a box goes through the **bootstrap and MMDS**
  (`src/daemon/guest.ts`, `setGuestData`), never through the init.
- The engine is a process-wide singleton configured by the environment: one engine per machine.
- **Traces** (`src/engine/trace.ts`, the « Traces » page of the docs): against `@opentelemetry/api` only,
  never an SDK. What an operation waits for is `engine.<op>`; what goes on after its answer is a root of
  its own (`sandbox.<what>`, linked, its id given back as `asyncTraceId`). Span names, attributes and
  `asyncTraceId` are a contract with Spunto's daemon: add, don't rename. No span for what is polled
  (`describe`, `list`…) nor on timers (`detached`).
- **`openapi.yaml` says what the daemon answers**: a route, a field or a status changed in `src/daemon` changes it in the same
  PR (`test/openapi.test.ts` fails otherwise), and a release changes its `info.version` with package.json.
- Comments say why, in the voice of the existing code; `§ n` refers to the design notes (Spunto's
  RFC 0039), summarized in the « Design notes » page of the docs.

## Working on it

```sh
npm ci && npm test          # the engine against a fake host (vitest), the agent for real if built
npm run build               # dist/ (Go needed for guest/: https://go.dev/dl)
npm run typecheck
scripts/up.sh               # a GCP machine with KVM + ZFS (4 h, deletes itself)
scripts/try.sh -- sbx ls    # this tree built, installed on it, a command run there
```

Nothing that touches a box is proven without a real machine: run `scripts/try.sh` before saying it works.

## On a Spunto worker

The Spunto project « Spunto Sandbox » starts the docs site by itself (`scripts/init.sh`, `scripts/start.sh`, under
process-compose: `pc attach`, `pc process logs site|docs -f`):

| | |
|---|---|
| `:3000` | **the build**, as sandbox.spunto.net serves it (`boiler start` on `docs/dist`, `install.sh` served by it; the docs from the snapshot unless `CMS_API_KEY` is set): the link to give the human who tests. Rebuilt by `scripts/start.sh` when `docs/` or `install.sh` changed, and at the end of each turn (Stop hook) |
| `:5173` | Vite's dev server, hot reload: to iterate |

The home (`/`) changes **here**: its words, links and figures (each a `Fact` with its source, English and French)
in `docs/lib/home.ts`, its sections in `docs/components/home-page.tsx`, composed in JSX of the design system's landing
blocks (`@spunto/design-system/marketing`: `Hero`, `Band`, `Steps`, `Stats`, `Compare`, `Faq`, `CtaBand`…, and the 3D
fleet from `/three`). The home and the 404 wear the design system's bar and footer (`SiteHeader`/`SiteFooter`,
`docs/components/site-chrome.tsx`); the docs keep their sidebar. `docs/lib/check-home.ts` checks the home (every text in
both languages, every figure sourced, real links): `docs/lib/home.test.ts` runs it, and an issue stops `vite build`
(`docs/vite.config.ts`), the CI's too. The home is served in English on `/` and in French on `/fr` (the docs in English
only); `<html lang>`, canonical, `hreflang`, Open Graph and the JSON-LD (`docs/components/open-graph.tsx`,
`json-ld.tsx`) are absolute on `siteUrl` (`docs/lib/shared.ts`), never on the request's host. The Open Graph cards are
`docs/public/og.png` (English) and `og-fr.png` (French, served on `/fr`), made from `docs/components/og-card.tsx` by
`npm run og-image` (headless Chrome; commit the PNGs).
`docs/lib/seo.test.ts` and `open-graph.test.ts` read the build served (`npm test` in `docs/` builds first).

The site is a **Spunto Boiler** app on a Node server (`boiler start`, the Cloud site's model: `spuntodotnet/cloud`, `site/`):
`docs/app.tsx` its routes (the home, `/docs` by `docsRoutes()` of `@spunto/boiler/docs`, `llms.txt`, each page's `.md`,
the sitemap), `docs/lib/server.ts` what nginx did (`/healthz`, `/install.sh`, `/openapi.yaml`, the RUM's `/o2/…`), `docs/components/docs-page.tsx`
the design system's docs look (`@spunto/design-system/boiler`) with the « From zero » videos as `embed` blocks. The
**documentation is written in Spunto CMS** (the list « Doc Sandbox » of the Work space, MCP `spunto-cms`), not in the
repository: `docs/lib/docs.ts` reads it with `CMS_API_KEY` (a reader's key, a secret of the service `site`; refreshed every
5 minutes, so publishing a page is enough), else the snapshot `docs/content/docs.json` (the tests, the image without a
key, a worker): `cd docs && CMS_API_KEY=… npm run docs:snapshot` rewrites it. `DOCS_SOURCE=snapshot` forces it. `vite build`
writes `docs/dist`, `npm test` builds then serves it as production does (`docs/lib/built-site.ts`) to check it.
Server action: none; the client components are the RUM, the videos and `components/interactions.tsx` (the theme).

A **diagram** is a whiteboard of the CMS (a `canvas` block, `{ nodes, edges }`: edited by hand there, or as JSON through the MCP), drawn as SVG on
the server, no script: `docs/lib/diagram.ts` reads it (its top comment says what it makes of a title, a frame, « ✓ », a colour), lays it out twice (as placed
in the CMS for a computer, one node under the other for a phone) and says it in words for `llms.txt`, the `.md`, the search and screen readers;
`docs/components/diagram.tsx` draws it. `docs/lib/diagram.test.ts` refuses, in the snapshot, a text that overflows or nodes that overlap.

The **API reference** (`/docs/api/reference`, a page per tag, under the CMS's « REST API » in the menu) is made of `openapi.yaml` at build time
(`docs/vite.config.ts` parses it): `docs/lib/openapi.ts` its model and pages, `docs/lib/api-examples.ts` the curl and SDK calls (values from the
spec's examples only: an operation whose JSON body has none shows no call; a method added to the SDK goes in its table),
`docs/components/api-reference.tsx` the page, drawn by the design system's `ApiOperation`. To change what it says, change the spec. It is also in the
search, the sitemap, `llms.txt`, as `.md`, and the spec as JSON on `/openapi.json`. `docs/lib/openapi.test.ts` typechecks every SDK call against `src/client`.

A worker has **no KVM**: the daemon and boxes run on a throwaway GCP machine — `scripts/up.sh` then
`scripts/try.sh` (above). gcloud is signed in by `scripts/start.sh` as `sandbox-e2e`, a service account that may
only make, reach and delete machines and disks named `sbx-*` (its key: the project's secret
`GCP_SERVICE_ACCOUNT_KEY_B64`). Go is in `~/.local/go/bin` (`scripts/init.sh`).

## Who reads the site

The RUM of Spunto Cloud's observability (https://cloud.spunto.net, org « Hammerbot »), application
`spunto-sandbox/site` — the service `site` of the project `spunto-sandbox`, which serves sandbox.spunto.net (`docs/lib/rum.ts`):
views, clicks, errors, replays (inputs masked), and `video: play` / `video: ended` actions on the « From zero » chapters,
service `sandbox-docs`, `env` always `production`. Nothing in the code: the console sets `SPUNTO_RUM_SITE` (the gate,
`otel.cloud.spunto.net`), `SPUNTO_RUM_CLIENT_TOKEN` (a public `scr_…` token) and `SPUNTO_RUM_APPLICATION_ID` in the
service, which `docs/lib/server.ts` reads. The page fetches `GET /o2/config` (the token and the application; 204 without the variables:
locally, on a worker, under `vite dev`, nothing is sent), then writes to `/o2/rum/v1/<org>/<stream>` on the site
itself, relayed to `https://<SPUNTO_RUM_SITE>/rum/…` by `docs/lib/server.ts` with the browser's `Origin`: the gate takes the token only from the service's addresses
(sandbox.spunto.net, its `*.cloud.spunto.net` host), 403 otherwise. The visitor's address goes with it (`X-Client-IP`, written by Spunto Cloud's proxy; never
`X-Forwarded-For`, which a visitor can write, nor a cookie), kept as it is, to place the visits.

## Releases

A tag `v<version>` (= package.json, and `info.version` of openapi.yaml) → `.github/workflows/release.yml`: the tarball
`spunto-sandbox-linux-x64.tar.gz` (sandboxd.mjs, sbx.mjs, sbx-agent) and the npm tarball, as release
assets, and that npm tarball published as `@spunto/sandbox` (trusted publishing: no npm token, the
workflow's OIDC identity; 0.1.1 was published by hand to create the package).
