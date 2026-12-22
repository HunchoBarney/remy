import path from "node:path"
import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig, type Plugin } from "vite"

/** Everything the first paint loads goes in one file, which gzips smaller than the many pieces the later views would split it into. */
const oneFirstFile: Plugin = {
  name: "one-first-file",
  config: ({ build }) => build?.lib ? undefined : { build: { rolldownOptions: { output: { codeSplitting: { groups: [{ name: "app", tags: ["$initial"] }] } } } } },
}

export default defineConfig({
  base: "./",
  plugins: [react(), tailwindcss(), oneFirstFile],
  // Tests run the brain's own core, which finds its one package here.
  resolve: { alias: { "@": path.resolve(__dirname, "./src"), ...(process.env.VITEST && { zod: path.resolve(__dirname, "./node_modules/zod") }) } },
  server: process.env.VITEST ? { fs: { allow: [__dirname, path.resolve(__dirname, "../release-notes"), path.resolve(__dirname, "../../../brain/src")] } } : undefined,
  build: { target: "safari16", assetsInlineLimit: 0, chunkSizeWarningLimit: 1500 },
})
