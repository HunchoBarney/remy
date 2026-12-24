import { Link } from "@tanstack/react-router";
import { SiteFooter } from "@/components/site-footer";
import { SiteHeader } from "@/components/site-header";

/**
 * Rendered by the router's `defaultErrorComponent`. The router's own default
 * prints the error message onto the page; this one shows the visitor a plain
 * sentence and keeps the details in the console, where they belong.
 */
export function ErrorPage({ error }: { error: unknown }) {
  if (import.meta.env.DEV) console.error(error);

  return (
    <>
      <title>Something went wrong</title>
      <meta name="robots" content="noindex" />
      <SiteHeader />
      <main className="mx-auto flex max-w-5xl flex-col items-center gap-4 px-6 py-32 text-center">
        <h1 className="text-4xl font-semibold">Something went wrong</h1>
        <p className="max-w-md text-fg-muted">
          That page could not be loaded. Try again, or head back to the start.
        </p>
        <Link
          to="/"
          className="mt-4 rounded-lg bg-accent px-4 py-2 text-sm font-medium text-accent-fg transition-opacity hover:opacity-90"
        >
          Back to home
        </Link>
      </main>
      <SiteFooter />
    </>
  );
}
