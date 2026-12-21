import { CodeBlock } from '@spunto/design-system/marketing'
import ts from '@shikijs/langs/typescript'
import githubDark from '@shikijs/themes/github-dark'
import { createHighlighterCoreSync } from 'shiki/core'
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript'

// A snippet of the home (the SDK's), highlighted on the server as the docs' code is (MDX, at build time): the design
// system's `CodeBlock` draws the tokens it is given and has no highlighter of its own. One language, one
// theme, the JavaScript engine: no WASM, nothing in the browser.

const highlighter = createHighlighterCoreSync({ themes: [githubDark], langs: [ts], engine: createJavaScriptRegexEngine() })

/** The code's tokens, coloured, in the design system's `CodeBlock` (on its night surface); the file's name above it. */
export function Code({ code, filename }: { code: string; filename?: string }) {
  const { tokens } = highlighter.codeToTokens(code, { lang: 'typescript', theme: 'github-dark' })
  return <CodeBlock code={code} filename={filename} tokens={tokens} wrap frame="night" />
}
