import { cpSync } from "node:fs"
import path from "node:path"
import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig, type Plugin } from "vite"

/** The preview's mock agent frames live in preview/, outside public/, so only `--mode preview` builds carry them and the app bundle never does. */
const previewFrames: Plugin = {
  name: "preview-frames",
  apply: (_, env) => env.mode === "preview",
  closeBundle() {
    cpSync(path.resolve(__dirname, "preview/frames"), path.resolve(__dirname, "dist/frames"), { recursive: true })
  },
}

export default defineConfig({
  base: "./",
  plugins: [react(), tailwindcss(), previewFrames],
  resolve: { alias: { "@": path.resolve(__dirname, "./src") } },
  build: { target: "safari16", assetsInlineLimit: 0 },
})
