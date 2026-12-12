import {
  defineConfig,
  defineCollections,
  frontmatterSchema,
} from "fumadocs-mdx/config";
import { z } from "zod";

const pageFrontmatter = frontmatterSchema.extend({
  description: z.string().min(1),
});

// Compiled so the fumadocs-mdx plugin turns content/legal/*.mdx into modules;
// the privacy and terms routes import those files directly.
export const legal = defineCollections({
  type: "doc",
  dir: "content/legal",
  schema: pageFrontmatter,
});

export const help = defineCollections({
  type: "doc",
  dir: "content/help",
  schema: pageFrontmatter,
});

// The /docs guides. Each page also exports its headings (toc) and
// structuredData, which feed the On this page list and the local search.
export const docs = defineCollections({
  type: "doc",
  dir: "content/docs",
  schema: pageFrontmatter,
});

export default defineConfig({});
