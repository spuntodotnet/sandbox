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
- **Traces** (`src/engine/trace.ts`, `docs/content/docs/tracing.mdx`): against `@opentelemetry/api` only,
  never an SDK. What an operation waits for is `engine.<op>`; what goes on after its answer is a root of
  its own (`sandbox.<what>`, linked, its id given back as `asyncTraceId`). Span names, attributes and
  `asyncTraceId` are a contract with Spunto's daemon: add, don't rename. No span for what is polled
  (`describe`, `list`…) nor on timers (`detached`).
- Comments say why, in the voice of the existing code; `§ n` refers to the design notes (Spunto's
  RFC 0039), summarized in `docs/content/docs/design.mdx`.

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
| `:3000` | **the build**, as sandbox.spunto.net serves it (`docs/dist/static` + `install.sh`, `scripts/serve.mjs`): the link to give the human who tests. Rebuilt by `scripts/start.sh` when `docs/` or `install.sh` changed, and at the end of each turn (Stop hook) |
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
`docs/lib/seo.test.ts` and `open-graph.test.ts` read the build: `npm run build` before `npm test` in `docs/`.

The site is a **Spunto Boiler** app exported as files (`boiler({ export })`, https://boiler.spunto.net/docs/static-export):
`docs/app.tsx` its routes (every one a GET: the pages, `/api/search`, `llms.txt`, each page's `.md`, its Open Graph
image, the sitemap), `docs/lib/docs.ts` the pages (`content/docs/**/*.mdx`, ordered by their `meta.json` as fumadocs
read them), `docs/components/` fumadocs' look written again on the design system's tokens (`docs/global.css`).
`vite build` writes `docs/dist/static`, which nginx serves as it is (`Dockerfile`, `docs/nginx.conf`): a page is
`docs/cli.html`, a click fetches `docs/cli.rsc.txt` and swaps the page without reloading it. Nothing runs on a server: no
server action, no route other than GET (the build says so if one appears). The few client components: the search,
the table of contents, the RUM, the videos, and `components/interactions.tsx` for the buttons the server draws.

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
service; at startup `docs/nginx-rum.sh` (the image's `/docker-entrypoint.d/40-rum.sh`) writes them in
`/etc/nginx/rum.conf`. The page fetches `GET /o2/config` (the token and the application; 204 without the variables:
locally, on a worker, under `vite dev`, nothing is sent), then writes to `/o2/rum/v1/<org>/<stream>` on the site
itself, relayed to `https://<SPUNTO_RUM_SITE>/rum/…` by `docs/nginx.conf` (and `scripts/serve.mjs` on a worker, if
given the variables) with the browser's `Origin`: the gate takes the token only from the service's addresses
(sandbox.spunto.net, its `*.cloud.spunto.net` host), 403 otherwise. No geolocation (no visitor's address is sent).

## Releases

A tag `v<version>` (= package.json) → `.github/workflows/release.yml`: the tarball
`spunto-sandbox-linux-x64.tar.gz` (sandboxd.mjs, sbx.mjs, sbx-agent) and the npm tarball, as release
assets, and that npm tarball published as `@spunto/sandbox` (trusted publishing: no npm token, the
workflow's OIDC identity, no provenance: jobs run on Spunto CI (`runs-on: spunto`), no GitHub runner; 0.1.1 was published by hand to create the package).
