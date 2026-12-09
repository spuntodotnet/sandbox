import ts from '@shikijs/langs/typescript'
import githubDark from '@shikijs/themes/github-dark'
import { createHighlighterCoreSync } from 'shiki/core'
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript'

// A snippet of the home (the SDK's), highlighted on the server as the docs' code is (MDX, at build time): the design
// system's `CodeBlock` is plain on purpose, and the brand kit's highlighter went with the edition. One language, one
// theme, the JavaScript engine: no WASM, nothing in the browser.

const highlighter = createHighlighterCoreSync({ themes: [githubDark], langs: [ts], engine: createJavaScriptRegexEngine() })

/** The code's tokens, coloured, on the design system's code surface; the file's name above it. */
export function Code({ code, filename }: { code: string; filename?: string }) {
  const { tokens } = highlighter.codeToTokens(code, { lang: 'typescript', theme: 'github-dark' })
  return (
    <figure translate="no" className="overflow-hidden rounded-[calc(var(--radius)*2)] border border-white/10 bg-code-surface text-stone-200 shadow-[0_30px_80px_-24px_rgb(0_0_0/0.55)]">
      {filename && <figcaption className="border-b border-white/10 px-4 py-2 font-mono text-[11px] text-stone-200/55">{filename}</figcaption>}
      <pre className="night-scroll overflow-x-auto whitespace-pre-wrap break-words px-4 py-4 font-mono text-[12px] leading-[1.75] md:px-5 md:text-[13px]">
        <code>
          {tokens.map((line, i) => (
            <span key={i} className="block">
              {line.map((t, j) => (
                <span key={j} style={{ color: t.color }}>
                  {t.content}
                </span>
              ))}
              {line.length === 0 && ' '}
            </span>
          ))}
        </code>
      </pre>
    </figure>
  )
}
