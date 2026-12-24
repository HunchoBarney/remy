import { createFileRoute, Link } from "@tanstack/react-router";
import Content, { frontmatter } from "../../../content/help/whats-included.mdx";
import { Prose, proseComponents } from "@/components/prose";
import { buildPageSeo, pricingImage } from "@/lib/seo";

export const Route = createFileRoute("/_site/whats-included")({
  head: () =>
    buildPageSeo({
      title: frontmatter.title,
      description: frontmatter.description,
      path: "/whats-included",
      image: pricingImage,
    }),
  component: WhatsIncluded,
});

function WhatsIncluded() {
  return (
    <div className="mx-auto max-w-3xl px-5 py-16 md:px-6 md:py-24">
      <h1 className="mb-6 text-4xl font-semibold tracking-[-0.03em] md:text-5xl">
        {frontmatter.title}
      </h1>
      <p className="mb-10 text-lg text-fg-muted">
        The exact allowances behind each plan on the{" "}
        <Link to="/pricing" className="text-fg underline underline-offset-4">
          pricing page
        </Link>
        .
      </p>
      <Prose>
        <Content components={proseComponents} />
      </Prose>
    </div>
  );
}
