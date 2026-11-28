import { createGetUrl } from 'fumadocs-core/source';

export const appName = 'Spunto Sandbox';
/** Where the site is served: absolute URLs (Open Graph, canonical, sitemap) are made from it. */
export const siteUrl = 'https://sandbox.spunto.net';
export const docsRoute = '/docs';
export const docsImageRoute = '/og/docs';

export const gitConfig = {
  user: 'spuntodotnet',
  repo: 'sandbox',
  branch: 'main',
};

const getImageUrl = createGetUrl(docsImageRoute);

export function getPageImageUrl(page: { slugs: string[]; locale?: string }) {
  const segments = [...page.slugs, 'image.png'];

  return { segments, url: getImageUrl(segments, page.locale) };
}
