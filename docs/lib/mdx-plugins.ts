// What the MDX compiler adds to each page at build time, so that nothing is worked out in the browser: its table of
// contents (`export const toc`), and the title of a code block (```ts title="try.mts").
import type { ShikiTransformer } from '@shikijs/types'
import { valueToEstree } from 'estree-util-value-to-estree'
import type { Element, Root } from 'hast'
import { toString } from 'hast-util-to-string'
import { visit } from 'unist-util-visit'

export type TocEntry = { depth: number; id: string; title: string }

/** `export const toc`: the page's h2, h3 and h4, with the ids rehype-slug gave them (run after it). */
export function rehypeToc() {
  return (tree: Root) => {
    const toc: TocEntry[] = []
    visit(tree, 'element', (node: Element) => {
      const depth = /^h([2-4])$/.exec(node.tagName)?.[1]
      if (depth && typeof node.properties.id === 'string')
        toc.push({ depth: Number(depth), id: node.properties.id, title: toString(node) })
    })
    tree.children.unshift({
      type: 'mdxjsEsm',
      value: '',
      data: {
        estree: {
          type: 'Program',
          sourceType: 'module',
          body: [
            {
              type: 'ExportNamedDeclaration',
              specifiers: [],
              declaration: {
                type: 'VariableDeclaration',
                kind: 'const',
                declarations: [{ type: 'VariableDeclarator', id: { type: 'Identifier', name: 'toc' }, init: valueToEstree(toc) }],
              },
            },
          ],
        },
      },
    } as never)
  }
}

/** A code block's `title="…"` and its language, on its <pre>: the MDX `pre` draws them (components/mdx.tsx). */
export const codeMeta: ShikiTransformer = {
  name: 'code-meta',
  pre(node) {
    const title = /title="([^"]*)"/.exec((this.options.meta as { __raw?: string } | undefined)?.__raw ?? '')?.[1]
    if (title) node.properties['data-title'] = title
    node.properties['data-lang'] = this.options.lang
  },
}
