import { createFileRoute, Outlet } from "@tanstack/react-router";
import { DocsBrowse, DocsSidebar } from "@/components/docs/docs-nav";
import { DocsSearch } from "@/components/docs/docs-search";
import { isDocsPreview } from "@/lib/docs";

export const Route = createFileRoute("/_site/docs")({
  component: DocsLayout,
});

function DocsLayout() {
  return (
    <div className="docs">
      {isDocsPreview && (
        <p role="note" className="docs-preview-note">
          <strong>Preview only.</strong> Downloads, account changes and
          connections are disabled here.
        </p>
      )}
      <div className="docs-grid">
        <aside className="docs-aside">
          <DocsSearch />
          <DocsBrowse />
          <DocsSidebar />
        </aside>
        <div className="docs-main">
          <Outlet />
        </div>
      </div>
    </div>
  );
}
