import '../global.css'
import { type LayoutProps, Meta } from '@spunto/boiler'
import { FontPreloads } from '@spunto/design-system/fonts'
import { appName, localeOf } from '../lib/shared'
import { Interactions } from './interactions'
import { Rum } from './rum'

// Before the first paint: the theme the visitor chose (the toggle: the design system's `SiteThemeToggle`), else the
// system's; the key is next-themes' (what fumadocs used), so a choice made on the old site carries over.

// (The design system's `siteThemeScript()` does the same, but it sits in a client file: it can't be called on a server
// component, which this layout is. Same key, same values.)
const themeScript = `try{var t=localStorage.getItem('theme'),d=t==='dark'||(t!=='light'&&matchMedia('(prefers-color-scheme: dark)').matches),e=document.documentElement;e.classList.toggle('dark',d);e.style.colorScheme=d?'dark':'light'}catch(_){}`

/** The document around every page: the head, and what every page shares — the search, the copy buttons, the RUM. */
export function Layout(props: LayoutProps) {
  return (
    // its language from its path (/fr: the French home), never from the visitor's headers: a page is one language
    <html lang={localeOf(props.c.req.path)} data-product="sandbox" suppressHydrationWarning>
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <script dangerouslySetInnerHTML={{ __html: themeScript }} />
        <Meta title={props.title} description={props.description} />
        <meta property="og:site_name" content={appName} />
        <meta property="og:type" content="website" />
        <meta name="twitter:card" content="summary_large_image" />
        {props.title && <meta name="twitter:title" content={props.title} />}
        {props.description && <meta name="twitter:description" content={props.description} />}
        <FontPreloads />
      </head>
      <body className="flex flex-col min-h-screen font-sans">
        {props.children}
        <Interactions />
        <Rum />
      </body>
    </html>
  )
}
