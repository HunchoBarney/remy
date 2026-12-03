import { Link } from "@tanstack/react-router";
import { SiteFooter } from "@/components/site-footer";
import { SiteHeader } from "@/components/site-header";
import { siteConfig } from "@/site.config";

/**
 * Rendered by the router's `defaultNotFoundComponent`, which sits outside the
 * `_site` layout — so this component brings its own header and footer. The
 * <title> and robots tag are rendered here rather than in a route `head()`
 * because no route owns an unknown URL; React 19 hoists both into <head>.
 */
export function NotFound() {
  return (
    <>
      <title>{`Page not found - ${siteConfig.name}`}</title>
      <meta name="robots" content="noindex" />
      <SiteHeader />
      <main className="mx-auto flex max-w-5xl flex-col items-center gap-4 px-6 py-32 text-center">
        <p className="text-6xl font-semibold text-fg-muted">404</p>
        <h1 className="text-4xl font-semibold">Page not found</h1>
        <p className="max-w-md text-fg-muted">
          That page may have been moved or renamed.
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
