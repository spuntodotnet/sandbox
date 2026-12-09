import { HOME, type Locale } from '../lib/home'
import { githubUrl, homePath, siteUrl } from '../lib/shared'

// The home described for search engines (https://schema.org, JSON-LD): who makes it (Spunto), what it is (open-source
// software, Apache-2.0, its repository) and its questions — the very words the page shows (lib/home.ts), in its
// language; lib/seo.test.ts checks they are.

export function homeJsonLd(locale: Locale) {
  const { hero, faq, meta } = HOME
  const url = `${siteUrl}${homePath(locale)}`
  const spunto = { '@type': 'Organization', '@id': 'https://spunto.net/#organization', name: 'Spunto', url: 'https://spunto.net' }
  return {
    '@context': 'https://schema.org',
    '@graph': [
      spunto,
      {
        '@type': ['SoftwareApplication', 'SoftwareSourceCode'],
        '@id': `${siteUrl}/#software`,
        name: 'Spunto Sandbox',
        headline: meta.title[locale],
        description: hero.lede[locale],
        url,
        inLanguage: locale,
        applicationCategory: 'DeveloperApplication',
        operatingSystem: 'Linux (x86_64, KVM)',
        isAccessibleForFree: true,
        offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
        license: 'https://www.apache.org/licenses/LICENSE-2.0',
        codeRepository: githubUrl,
        programmingLanguage: ['TypeScript', 'Go'],
        installUrl: `${siteUrl}/install.sh`,
        publisher: { '@id': spunto['@id'] },
        author: { '@id': spunto['@id'] },
      },
      {
        '@type': 'FAQPage',
        '@id': `${url}#faq`,
        url: `${url}#faq`,
        inLanguage: locale,
        mainEntity: faq.items.map((it) => ({
          '@type': 'Question',
          name: it.q[locale],
          acceptedAnswer: { '@type': 'Answer', text: it.a[locale] },
        })),
      },
    ],
  }
}

export function JsonLd({ data }: { data: object }) {
  // `<` escaped: a string of the data can't close the script
  return <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(data).replace(/</g, '\\u003c') }} />
}
