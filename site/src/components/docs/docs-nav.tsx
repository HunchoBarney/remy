import { Link, useLocation } from "@tanstack/react-router";
import { guides } from "@/lib/docs";

function GuideLinks() {
  const { pathname } = useLocation();
  return (
    <ul className="docs-guides">
      {guides.map((g) => {
        const current = pathname === g.href;
        return (
          <li key={g.slug}>
            <Link
              to={g.href}
              aria-current={current ? "page" : undefined}
              className="docs-guide-link"
            >
              {g.title}
            </Link>
          </li>
        );
      })}
    </ul>
  );
}

/** Desktop: the nine guides at the left. */
export function DocsSidebar() {
  return (
    <nav aria-label="Guides" className="docs-sidebar">
      <p className="docs-eyebrow">Guides</p>
      <GuideLinks />
    </nav>
  );
}

/** Phone: the same nine guides in an in-flow disclosure that starts closed
 * on every new page. */
export function DocsBrowse() {
  const { pathname } = useLocation();
  return (
    <details key={pathname} className="docs-browse">
      <summary>Browse docs</summary>
      <nav aria-label="Guides">
        <GuideLinks />
      </nav>
    </details>
  );
}
