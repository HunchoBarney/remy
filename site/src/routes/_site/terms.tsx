import { createFileRoute } from "@tanstack/react-router";
import Content, { frontmatter } from "../../../content/legal/terms.mdx";
import { LegalPage } from "@/components/legal-page";
import { buildPageSeo } from "@/lib/seo";

export const Route = createFileRoute("/_site/terms")({
  head: () =>
    buildPageSeo({
      title: frontmatter.title,
      description: frontmatter.description,
      path: "/terms",
    }),
  component: Terms,
});

function Terms() {
  return <LegalPage title={frontmatter.title} Content={Content} />;
}
