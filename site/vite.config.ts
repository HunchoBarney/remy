import react from "@vitejs/plugin-react";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";
import tsConfigPaths from "vite-tsconfig-paths";
import tailwindcss from "@tailwindcss/vite";
import mdx from "fumadocs-mdx/vite";
import { siteConfig } from "./src/site.config";

export default defineConfig({
  server: {
    port: 3000,
  },
  // Fonts stay files: the CSP allows font-src 'self', not data: URIs.
  build: {
    assetsInlineLimit: (file) => (file.endsWith(".woff2") ? false : undefined),
  },
  ssr: {
    resolve: {
      conditions: ["worker", "import", "module", "default"],
    },
  },
  plugins: [
    mdx(await import("./source.config")),
    tailwindcss(),
    tsConfigPaths({
      projects: ["./tsconfig.json"],
    }),
    cloudflare({
      viteEnvironment: { name: "ssr" },
    }),
    tanstackStart({
      pages: [
        { path: "/" },
        {
          path: "/#waitlist",
          prerender: { enabled: false },
          sitemap: { exclude: true },
        },
      ],
      router: {
        // Split route `loader`s out of the eager route tree too, not just
        // `component`s. Without this, anything a loader imports lands in the
        // chunk every page downloads — which is how fumadocs-ui leaks off /docs.
        codeSplittingOptions: {
          defaultBehavior: [["component"], ["loader"]],
        },
      },
      // Every route is rendered to static HTML at build time; the crawler then
      // follows the <a href> links it finds to reach the rest of the site.
      prerender: {
        enabled: true,
        // Start at "/" and follow every <a href> in the rendered HTML. This is
        // also the rule for the sitemap: a page nothing links to is a page
        // neither the crawler nor a search engine will find.
        crawlLinks: true,
        // Route enumeration would add a second, trailing-slash copy of every
        // index route ("/blog/" next to the crawled "/blog") and duplicate it
        // in the sitemap. The crawl finds the canonical form on its own.
        autoStaticPathsDiscovery: false,
        filter: (page) => {
          if (page.path.includes("#")) {
            page.sitemap = { ...page.sitemap, exclude: true };
            return false;
          }
          return page.path !== "/billing" && page.path !== "/billing/";
        },
      },
      sitemap: { enabled: true, host: siteConfig.url },
    }),
    react(),
  ],
});
