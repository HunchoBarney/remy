import type { ComponentType } from "react";
import { Prose, proseComponents } from "@/components/prose";

/**
 * One legal page: the title from the .mdx frontmatter, a note that the text is
 * a draft awaiting a lawyer's review, then its body. What to confirm is listed
 * in each .mdx file's opening comment.
 */
export function LegalPage({
  title,
  Content,
}: {
  title: string;
  Content: ComponentType<{ components?: Record<string, unknown> }>;
}) {
  return (
    <div className="mx-auto max-w-3xl px-5 py-16 md:px-6 md:py-24">
      <h1 className="mb-6 text-4xl font-semibold tracking-[-0.03em] md:text-5xl">
        {title}
      </h1>
      <p
        role="note"
        className="mb-10 rounded-2xl border border-border bg-bg-raised px-5 py-4 text-sm text-fg-muted"
      >
        <strong className="font-medium text-fg">
          Draft, needs lawyer review.
        </strong>{" "}
        Proposed for the December 15 waitlist and the private beta. Anything
        marked Pending still needs the owner&rsquo;s approval.
      </p>
      <Prose>
        <Content components={proseComponents} />
      </Prose>
    </div>
  );
}
