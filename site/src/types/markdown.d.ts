declare module "*.md" {
  import type { ComponentType } from "react";

  export const frontmatter: {
    title: string;
    description?: string;
    [key: string]: unknown;
  };

  const MDXContent: ComponentType<{
    components?: Record<string, unknown>;
  }>;

  export default MDXContent;
}

declare module "*.mdx" {
  import type { ComponentType } from "react";
  import type { TOCItemType } from "fumadocs-core/toc";
  import type { StructuredData } from "fumadocs-core/mdx-plugins";

  export const toc: TOCItemType[];
  export const structuredData: StructuredData;

  export const frontmatter: {
    title: string;
    description: string;
    [key: string]: unknown;
  };

  const MDXContent: ComponentType<{
    components?: Record<string, unknown>;
  }>;

  export default MDXContent;
}
