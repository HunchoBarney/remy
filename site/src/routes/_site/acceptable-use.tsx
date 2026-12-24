import { createFileRoute } from "@tanstack/react-router";
import Content, {
  frontmatter,
} from "../../../content/legal/acceptable-use.mdx";
import { LegalPage } from "@/components/legal-page";
import { buildPageSeo } from "@/lib/seo";

export const Route = createFileRoute("/_site/acceptable-use")({
  head: () =>
    buildPageSeo({
      title: frontmatter.title,
      description: frontmatter.description,
      path: "/acceptable-use",
    }),
  component: AcceptableUse,
});

function AcceptableUse() {
  return <LegalPage title={frontmatter.title} Content={Content} />;
}
