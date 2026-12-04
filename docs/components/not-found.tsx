import { HomeLayout } from './home-page'

/** 404.html: what nginx answers for a path the export doesn't have. */
export function NotFoundPage() {
  return (
    <HomeLayout>
      <div className="flex flex-1 flex-col items-center justify-center gap-4 px-4 py-24 text-center">
        <p className="font-mono text-sm text-muted-foreground">404</p>
        <h1 className="text-2xl font-semibold">This page could not be found.</h1>
        <p className="text-muted-foreground">
          The <a href="/docs" className="font-medium text-foreground underline decoration-primary underline-offset-4">docs</a> start here, and the search
          finds the rest.
        </p>
      </div>
    </HomeLayout>
  )
}
