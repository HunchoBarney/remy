import type { ComponentType } from "react";
import * as getStarted from "../../content/docs/get-started.mdx";
import * as permissions from "../../content/docs/permissions.mdx";
import * as talking from "../../content/docs/talking.mdx";
import * as connectingApps from "../../content/docs/connecting-apps.mdx";
import * as approvalsAndSafety from "../../content/docs/approvals-and-safety.mdx";
import * as devices from "../../content/docs/devices.mdx";
import * as privacyAndData from "../../content/docs/privacy-and-data.mdx";
import * as troubleshooting from "../../content/docs/troubleshooting.mdx";
import * as plans from "../../content/docs/plans.mdx";

type Guide = typeof getStarted;

export type DocsGuide = {
  slug: string;
  href: string;
  title: string;
  description: string;
  Content: ComponentType<{ components?: Record<string, unknown> }>;
  toc: Guide["toc"];
  structuredData: Guide["structuredData"];
};

export { docsIntro, docsTitle } from "@/lib/docs-meta";

/** The nine guides in reading order. Navigation, previous/next, the index and
 * search all come from this one list. */
export const guides: DocsGuide[] = (
  [
    ["get-started", getStarted],
    ["permissions", permissions],
    ["talking", talking],
    ["connecting-apps", connectingApps],
    ["approvals-and-safety", approvalsAndSafety],
    ["devices", devices],
    ["privacy-and-data", privacyAndData],
    ["troubleshooting", troubleshooting],
    ["plans", plans],
  ] as const
).map(([slug, guide]) => ({
  slug,
  href: `/docs/${slug}`,
  title: guide.frontmatter.title,
  description: guide.frontmatter.description,
  Content: guide.default,
  toc: guide.toc,
  structuredData: guide.structuredData,
}));

export const findGuide = (slug: string) => guides.find((g) => g.slug === slug);

/** Shown only in an isolated review build (VITE_DOCS_PREVIEW=1). */
export const isDocsPreview = import.meta.env.VITE_DOCS_PREVIEW === "1";
