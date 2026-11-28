import {
  defineConfig,
  defineCollections,
  frontmatterSchema,
} from "fumadocs-mdx/config";

// Compiled so the fumadocs-mdx plugin turns content/legal/*.mdx into modules;
// the privacy and terms routes import those files directly.
export const legal = defineCollections({
  type: "doc",
  dir: "content/legal",
  schema: frontmatterSchema,
});

export const help = defineCollections({
  type: "doc",
  dir: "content/help",
  schema: frontmatterSchema,
});

export default defineConfig({});
