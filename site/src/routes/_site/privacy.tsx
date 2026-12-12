import { createFileRoute } from "@tanstack/react-router";
import Content, { frontmatter } from "../../../content/legal/privacy.mdx";
import { LegalPage } from "@/components/legal-page";
import { buildPageSeo } from "@/lib/seo";

export const Route = createFileRoute("/_site/privacy")({
  head: () =>
    buildPageSeo({
      title: frontmatter.title,
      description: frontmatter.description,
      path: "/privacy",
    }),
  component: Privacy,
});

function Privacy() {
  return <LegalPage title={frontmatter.title} Content={Content} />;
}
