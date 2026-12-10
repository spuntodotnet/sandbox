'use client';
// Who reads the site: the RUM of Spunto Cloud's observability (application `spunto-sandbox/site`, the service that
// serves sandbox.spunto.net). Views, Web Vitals, clicks, JS errors and replays (inputs masked); the video chapters
// send `video: play` / `video: ended` actions.
// - Configured by the server: `GET /o2/config` gives the `scr_…` token and the application the console sets in the
//   service (SPUNTO_RUM_*, docs/nginx-rum.sh). Without them (locally, on a worker) it answers 204: nothing is sent.
// - Sent to the site's own origin, `/o2/…`, relayed to Spunto Cloud's gate by nginx (docs/nginx.conf) or by
//   scripts/serve.mjs on a worker: ad blockers cut analytics hosts, not a route of the site.
// - Loaded after the page, in chunks of its own: the first paint does not wait for it.
// The `scr_…` token only lets the service's own addresses write its RUM: public by construction.
type Rum = typeof import('@openobserve/browser-rum').openobserveRum;
type RumConfig = { clientToken: string; applicationId: string };
let rum: Rum | null = null;
let started = false;
// the actions sent before the SDK runs (a video played while it loads), kept until it does; null: no RUM here
let pending: [string, Record<string, unknown> | undefined][] | null = [];

/** What `/o2/config` gives the SDK, or null: no RUM here. */
export async function rumConfig(): Promise<RumConfig | null> {
  try {
    const r = await fetch('/o2/config', { cache: 'no-store' });
    if (r.status !== 200) return null;
    const c = (await r.json()) as RumConfig;
    return c.clientToken && c.applicationId ? c : null;
  } catch {
    return null;
  }
}

export function startRum() {
  if (started) return;
  started = true;
  const go = async () => {
    try {
      const c = await rumConfig();
      if (!c) return;
      const [{ openobserveRum }, { openobserveLogs }] = await Promise.all([
        import('@openobserve/browser-rum'),
        import('@openobserve/browser-logs'),
      ]);
      const common = {
        clientToken: c.clientToken,
        site: location.host,
        organizationIdentifier: 'default',
        service: 'sandbox-docs',
        env: 'production',
        apiVersion: 'v1',
        proxy: ({ path, parameters }: { path: string; parameters: string }) => `${location.origin}/o2${path}?${parameters}`,
      };
      openobserveRum.init({
        ...common,
        applicationId: c.applicationId,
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
      for (const [name, context] of pending ?? []) rum.addAction(name, context);
    } catch {
      // no RUM, and nothing said about it
    } finally {
      pending = null;
    }
  };
  if (document.readyState === 'complete') setTimeout(go, 0);
  else addEventListener('load', () => setTimeout(go, 0), { once: true });
}

/** A named action (`video: play`…), sent when the RUM runs. */
export function rumAction(name: string, context?: Record<string, unknown>) {
  if (rum) rum.addAction(name, context);
  else if (pending && pending.length < 50) pending.push([name, context]);
}
