import { Clipboard, Info, Link, Terminal } from 'lucide-react'
import type { ComponentProps, ReactNode } from 'react'
import { TypeScriptIcon } from './icons'
import { ChapterVideo } from './video'

// What the pages' MDX is drawn with, on the server: fumadocs' components (Cards, Callout, Steps, its code blocks and
// headings) written again on the design system's tokens, with the classes fumadocs gave them — same look, no client
// code but the copy buttons' clicks (components/interactions.tsx).

function Heading({ as: As, id, children, ...props }: ComponentProps<'h2'> & { as: 'h2' | 'h3' | 'h4' }) {
  if (!id) return <As {...props}>{children}</As>
  return (
    <As id={id} className="group/heading flex scroll-m-28 flex-row items-center gap-1" {...props}>
      <a data-card="" href={`#${id}`}>
        {children}
      </a>
      <button
        type="button"
        data-copy-anchor={id}
        aria-live="polite"
        className="not-prose inline-flex shrink-0 items-center justify-center rounded-md p-1 text-sm font-medium text-muted-foreground opacity-0 transition-opacity hover:bg-accent hover:text-accent-foreground group-hover/heading:opacity-100 focus-visible:opacity-100 [&_svg]:size-4"
      >
        <Link />
        <span className="sr-only">Copy Anchor Link</span>
      </button>
    </As>
  )
}

const langIcon = (lang?: string) =>
  lang === 'ts' || lang === 'tsx' || lang === 'typescript' ? <TypeScriptIcon /> : <Terminal />

/** A code block: highlighted at build time (both themes), a title when it has one, a copy button. */
function Pre({ children, ...props }: ComponentProps<'pre'> & { 'data-title'?: string; 'data-lang'?: string }) {
  const { 'data-title': title, 'data-lang': lang, className, style, tabIndex: _, ...rest } = props
  return (
    <figure dir="ltr" className={`my-4 bg-card rounded-xl relative border not-prose overflow-hidden text-sm ${className ?? ''}`} style={style} tabIndex={-1}>
      {title && (
        <div className="flex text-muted-foreground items-center gap-2 h-9.5 border-b px-4">
          <div className="[&_svg]:size-3.5">{langIcon(lang)}</div>
          <figcaption className="flex-1 truncate">{title}</figcaption>
          <CopyCode className="-me-2" />
        </div>
      )}
      {!title && (
        <div className="absolute top-2 right-2 z-2 backdrop-blur-lg rounded-lg text-muted-foreground">
          <CopyCode />
        </div>
      )}
      <div
        tabIndex={0}
        className="text-[0.8125rem] py-3.5 overflow-auto max-h-[600px] scroll-container focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <pre {...rest} className="min-w-full w-max *:flex *:flex-col">
          {children}
        </pre>
      </div>
    </figure>
  )
}

function CopyCode({ className = '' }: { className?: string }) {
  return (
    <button
      type="button"
      data-copy-code
      aria-live="polite"
      className={`inline-flex items-center justify-center rounded-md p-1 text-sm font-medium transition-colors duration-100 hover:text-accent-foreground data-checked:text-accent-foreground [&_svg]:size-4 ${className}`}
    >
      <Clipboard />
      <span className="sr-only">Copy Text</span>
    </button>
  )
}

function Cards({ children }: { children: ReactNode }) {
  return <div className="grid grid-cols-2 gap-3 @container">{children}</div>
}

function Card({ title, description, href, children }: { title: string; description?: string; href?: string; children?: ReactNode }) {
  const body = (
    <>
      <h3 className="not-prose mb-1 text-sm font-medium">{title}</h3>
      {description && <p className="my-0! text-sm text-muted-foreground">{description}</p>}
      <div className="text-sm text-muted-foreground prose-no-margin empty:hidden">{children}</div>
    </>
  )
  const className = 'block rounded-xl border bg-card p-4 text-card-foreground transition-colors @max-lg:col-span-full'
  return href ? (
    <a data-card href={href} className={`${className} hover:bg-accent/80`}>
      {body}
    </a>
  ) : (
    <div className={className}>{body}</div>
  )
}

function Callout({ title, children }: { title?: ReactNode; children: ReactNode }) {
  return (
    <div className="flex gap-2 my-4 rounded-xl border bg-card p-3 ps-1 text-sm text-card-foreground">
      <div role="none" className="w-0.5 bg-[var(--callout-color)]/50 rounded-sm [--callout-color:var(--color-sky-500)]" />
      <Info className="size-5 -me-0.5 fill-sky-500 text-card" />
      <div className="flex flex-col gap-2 min-w-0 flex-1">
        {title && <p className="font-medium my-0!">{title}</p>}
        <div className="text-muted-foreground prose-no-margin empty:hidden">{children}</div>
      </div>
    </div>
  )
}

function Steps({ children }: { children: ReactNode }) {
  return <div className="steps">{children}</div>
}

function Step({ children }: { children: ReactNode }) {
  return <div className="step">{children}</div>
}

function A({ href = '', ...props }: ComponentProps<'a'>) {
  return /^https?:/.test(href) ? <a href={href} rel="noreferrer noopener" target="_blank" {...props} /> : <a href={href} {...props} />
}

function Table(props: ComponentProps<'table'>) {
  return (
    <div className="relative overflow-auto prose-no-margin my-6">
      <table {...props} />
    </div>
  )
}

export const mdxComponents = {
  h2: (props: ComponentProps<'h2'>) => <Heading as="h2" {...props} />,
  h3: (props: ComponentProps<'h3'>) => <Heading as="h3" {...props} />,
  h4: (props: ComponentProps<'h4'>) => <Heading as="h4" {...props} />,
  pre: Pre,
  a: A,
  table: Table,
  Cards,
  Card,
  Callout,
  Steps,
  Step,
  ChapterVideo,
}
