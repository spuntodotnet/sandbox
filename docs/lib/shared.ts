export const appName = 'Spunto Sandbox';
/** Where the site is served: absolute URLs (Open Graph, canonical, sitemap) are made from it — a static export has no
    request to read them from. */
export const siteUrl = 'https://sandbox.spunto.net';

export const gitConfig = {
  user: 'spuntodotnet',
  repo: 'sandbox',
  branch: 'main',
};

export const githubUrl = `https://github.com/${gitConfig.user}/${gitConfig.repo}`;

/** A page's Open Graph image: /og/docs/quickstart/image.png (the addresses fumadocs gave them). */
export const pageImageUrl = (url: string) => `/og${url}/image.png`;
