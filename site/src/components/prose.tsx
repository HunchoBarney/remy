import type { ComponentPropsWithoutRef, ReactNode } from "react";
import { Pending, SupportContact } from "@/components/pending";
import { siteConfig } from "@/site.config";

/**
 * Markdown rendering for the legal pages. The identity components let the
 * .mdx files say <Company />, <SupportEmail /> and <Domain /> so the
 * placeholders live in src/site.config.ts only.
 */
export const proseComponents = {
  table: (props: ComponentPropsWithoutRef<"table">) => (
    <div className="overflow-x-auto">
      <table {...props} />
    </div>
  ),
  Company: () => <>{siteConfig.company}</>,
  SupportEmail: SupportContact,
  Pending,
  Domain: () => <>{siteConfig.domain}</>,
  MacOS: () => <>{siteConfig.macOS}</>,
};

export function Prose({ children }: { children: ReactNode }) {
  return <div className="prose">{children}</div>;
}
