import path from "node:path"
import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"

export default defineConfig({
  base: "./",
  plugins: [react(), tailwindcss()],
  server: process.env.VITEST ? { fs: { allow: [__dirname, path.resolve(__dirname, "../release-notes")] } } : undefined,
  resolve: { alias: { "@": path.resolve(__dirname, "./src") } },
  server: process.env.VITEST ? { fs: { allow: [__dirname, path.resolve(__dirname, "../release-notes")] } } : undefined,
  build: { target: "safari16", assetsInlineLimit: 0 },
})
