import path from "node:path"
import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"

export default defineConfig({
  base: "./",
  plugins: [react(), tailwindcss()],
  // Tests run the brain's own core, which finds its one package here.
  resolve: { alias: { "@": path.resolve(__dirname, "./src"), ...(process.env.VITEST && { zod: path.resolve(__dirname, "./node_modules/zod") }) } },
  server: process.env.VITEST ? { fs: { allow: [__dirname, path.resolve(__dirname, "../release-notes"), path.resolve(__dirname, "../../../brain/src")] } } : undefined,
  build: { target: "safari16", assetsInlineLimit: 0 },
})
