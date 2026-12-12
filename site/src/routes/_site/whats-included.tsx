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
    <div className="mx-auto max-w-3xl px-5 pb-16 md:px-6 md:pb-24">
      <header className="py-16 md:py-24">
        <h1 className="text-5xl leading-[1.05] font-semibold tracking-[-0.035em] md:text-7xl">
          {frontmatter.title}
        </h1>
        <p className="mt-5 text-lg text-fg-muted md:text-xl">
          The exact allowances behind each plan on the{" "}
          <Link to="/pricing" className="text-fg underline underline-offset-4">
            pricing page
          </Link>
          .
        </p>
      </header>
      <Prose>
        <Content components={proseComponents} />
      </Prose>
    </div>
  );
}
