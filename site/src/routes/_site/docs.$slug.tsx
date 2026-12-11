import { createFileRoute, Link, notFound } from "@tanstack/react-router";
import type { ComponentPropsWithoutRef } from "react";
import { proseComponents } from "@/components/prose";
import { findGuide, guides } from "@/lib/docs";
import { docsTitle } from "@/lib/docs-meta";
import { buildPageSeo } from "@/lib/seo";

export const Route = createFileRoute("/_site/docs/$slug")({
  // The loader is split into the docs chunk, so the head reads the guide's
  // title from loader data instead of importing the guides itself.
  loader: ({ params }) => {
    const guide = findGuide(params.slug);
    if (!guide) throw notFound();
    return {
      slug: guide.slug,
      title: guide.title,
      description: guide.description,
      href: guide.href,
    };
  },
  head: ({ loaderData }) =>
    loaderData
      ? buildPageSeo({
          title: `${loaderData.title} | ${docsTitle}`,
          titleSuffix: null,
          description: loaderData.description,
          path: loaderData.href,
          ogType: "article",
        })
      : {},
  component: DocsArticle,
});

/** Same-site links go through the router; everything else stays a plain link. */
function DocLink({ href = "", ...props }: ComponentPropsWithoutRef<"a">) {
  if (href.startsWith("/")) {
    const [to, hash] = href.split("#");
    return <Link to={to} hash={hash} {...props} />;
  }
  return <a href={href} {...props} />;
}

const components = { ...proseComponents, a: DocLink };

function DocsArticle() {
  const { slug } = Route.useLoaderData();
  const index = guides.findIndex((g) => g.slug === slug);
  const guide = guides[index];
  const previous = guides[index - 1];
  const next = guides[index + 1];
  const sections = guide.toc.filter((item) => item.depth === 2);

  return (
    <div className="docs-article-grid">
      <article className="docs-article">
        <nav aria-label="Breadcrumb" className="docs-crumbs">
          <Link to="/docs">Docs</Link>
          <span aria-hidden>/</span>
          <span aria-current="page">{guide.title}</span>
        </nav>
        <header className="docs-header">
          <h1 className="docs-title">{guide.title}</h1>
          <p className="docs-lead">{guide.description}</p>
        </header>
        <div className="prose docs-prose">
          <guide.Content components={components} />
        </div>
        <nav aria-label="Previous and next guides" className="docs-pager">
          {previous ? (
            <Link to={previous.href} className="docs-pager-link" rel="prev">
              <span className="docs-pager-dir">Previous</span>
              <span className="docs-pager-title">{previous.title}</span>
            </Link>
          ) : (
            <span />
          )}
          {next ? (
            <Link
              to={next.href}
              className="docs-pager-link docs-pager-next"
              rel="next"
            >
              <span className="docs-pager-dir">Next</span>
              <span className="docs-pager-title">{next.title}</span>
            </Link>
          ) : (
            <span />
          )}
        </nav>
      </article>
      {sections.length > 1 && (
        <nav aria-label="On this page" className="docs-toc">
          <p className="docs-eyebrow">On this page</p>
          <ul>
            {sections.map((item) => (
              <li key={item.url}>
                <a href={item.url}>{item.title}</a>
              </li>
            ))}
          </ul>
        </nav>
      )}
    </div>
  );
}
