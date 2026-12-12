import { createFileRoute, Link } from "@tanstack/react-router";
import { guides } from "@/lib/docs";
import { docsIntro, docsTitle } from "@/lib/docs-meta";
import { buildPageSeo } from "@/lib/seo";

export const Route = createFileRoute("/_site/docs/")({
  head: () =>
    buildPageSeo({
      title: docsTitle,
      titleSuffix: null,
      description: docsIntro,
      path: "/docs",
    }),
  component: DocsIndex,
});

function DocsIndex() {
  return (
    <div className="docs-article">
      <header className="docs-header">
        <h1 className="docs-title">{docsTitle}</h1>
        <p className="docs-lead">{docsIntro}</p>
      </header>
      <ol className="docs-index">
        {guides.map((g) => (
          <li key={g.slug}>
            <Link to={g.href} className="docs-index-card">
              <span className="docs-index-title">{g.title}</span>
              <span className="docs-index-intro">{g.description}</span>
            </Link>
          </li>
        ))}
      </ol>
    </div>
  );
}
