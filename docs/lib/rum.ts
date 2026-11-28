'use client';
// Who reads the site: OpenObserve's RUM (service `sandbox-docs`), read by the Visitors page of Spunto's
// observability dashboard, like spunto.net and the other sites. Views, Web Vitals, clicks, JS errors and
// replays (inputs masked); the video chapters send `video: play` / `video: ended` actions.
// - Only on sandbox.spunto.net (`production`) and on a Spunto worker (`preview`, *.spunto.net); nothing
//   on localhost or anywhere else.
// - Sent to the site's own origin, `/o2/…`, relayed to OpenObserve by nginx (docs/nginx.conf) or by
//   scripts/serve.mjs on a worker: ad blockers cut analytics hosts, not a route of the site.
// - Loaded after the page, in chunks of its own: the first paint does not wait for it.
// The ingestion token only allows sending: public by construction.
const TOKEN = 'rumEfmOOyIMuT3580J2';
const SITE = 'sandbox.spunto.net';

type Rum = typeof import('@openobserve/browser-rum').openobserveRum;
let rum: Rum | null = null;
let started = false;

export function rumEnv(host: string): 'production' | 'preview' | null {
  if (host === SITE) return 'production';
  if (host.endsWith('.spunto.net')) return 'preview';
  return null;
}

export function startRum() {
  const env = rumEnv(location.hostname);
  if (started || !env) return;
  started = true;
  const go = () =>
    Promise.all([import('@openobserve/browser-rum'), import('@openobserve/browser-logs')])
      .then(([{ openobserveRum }, { openobserveLogs }]) => {
        const common = {
          clientToken: TOKEN,
          site: location.host,
          organizationIdentifier: 'default',
          service: 'sandbox-docs',
          env,
          apiVersion: 'v1',
          proxy: ({ path, parameters }: { path: string; parameters: string }) => `${location.origin}/o2${path}?${parameters}`,
        };
        openobserveRum.init({
          ...common,
          applicationId: 'sandbox-docs',
          trackUserInteractions: true,
          trackResources: true,
          trackLongTasks: true,
          defaultPrivacyLevel: 'mask-user-input',
          sessionSampleRate: 100,
          sessionReplaySampleRate: 100,
        });
        openobserveRum.startSessionReplayRecording();
        openobserveLogs.init({ ...common, forwardConsoleLogs: 'all', forwardErrorsToLogs: false, sessionSampleRate: 100 });
        rum = openobserveRum;
      })
      .catch(() => {});
  if (document.readyState === 'complete') setTimeout(go, 0);
  else addEventListener('load', () => setTimeout(go, 0), { once: true });
}

/** A named action (`video: play`…), when the RUM runs. */
export function rumAction(name: string, context?: Record<string, unknown>) {
  rum?.addAction(name, context);
}
