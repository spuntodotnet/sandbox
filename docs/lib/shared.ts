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

/** The languages of the site: the home is in both (/ and /fr), the docs in English only. */
export const locales = ['en', 'fr'] as const;
export type Locale = (typeof locales)[number];
/** The home in a language. */
export const homePath = (locale: Locale) => (locale === 'en' ? '/' : `/${locale}`);
/** A page's language, from its path: /fr and what is under it is French, the rest English. */
export const localeOf = (path: string): Locale => (path === '/fr' || path.startsWith('/fr/') ? 'fr' : 'en');
/** Open Graph's name of a language. */
export const ogLocale: Record<Locale, string> = { en: 'en_US', fr: 'fr_FR' };
