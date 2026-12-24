#!/usr/bin/env node
// Measures how Code feels while six tasks stream at once: the shipped bundle (dist/) in Chromium, with a stand-in for
// the Mac that pushes every 40 ms, as CodeHost.swift does. Synthetic data only.
//
//   npm run bench:code                       build, then small updates and full snapshots, with long conversations
//   npm run bench:code -- --no-build --slow 4  the same on a processor held to a quarter of its speed
//
// "Key to screen" is the browser's own Event Timing for keys typed into the message box while everything streams.
import { createServer } from "node:http"
import { readFile, stat, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, extname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const args = process.argv.slice(2)
const opt = (name, fallback) => { const i = args.indexOf("--" + name); return i < 0 ? fallback : args[i + 1] }
const slow = Number(opt("slow", 1))
const seconds = Number(opt("seconds", 8))
const { build } = await import("vite")
if (!args.includes("--no-build")) await build({ root, configFile: join(root, "vite.config.ts"), logLevel: "warn" })
const brainDir = await mkdtemp(join(tmpdir(), "remy-code-brain-"))
await build({
  root, configFile: join(root, "vite.config.ts"), logLevel: "warn", define: { "process.env.NODE_ENV": '"production"' },
  build: { outDir: brainDir, emptyOutDir: true, copyPublicDir: false, lib: { entry: join(root, "bench/brain.ts"), formats: ["iife"], name: "RemyBenchBrain", fileName: () => "brain.js" } },
})
const brainJs = await readFile(join(brainDir, "brain.js"), "utf8")
await rm(brainDir, { recursive: true, force: true })
const profile = JSON.parse(await readFile(join(root, "bench/profiles.json"), "utf8")).local

const dist = join(root, "dist")
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".json": "application/json" }
const server = createServer(async (req, res) => {
  const path = join(dist, decodeURIComponent(new URL(req.url, "http://x").pathname))
  try {
    if (!path.startsWith(dist) || !(await stat(path)).isFile()) throw 0
    res.writeHead(200, { "content-type": types[extname(path)] ?? "application/octet-stream" }).end(await readFile(path))
  } catch { res.writeHead(404).end() }
})
await new Promise((r) => server.listen(0, "127.0.0.1", r))

// Runs in the page: six running tasks, each with a long conversation, all writing.
function mac() {
  const answer = "The checkout page reads the total before the cart has loaded, so I am moving the read behind the same guard. ".repeat(4)
  const threads = Array.from({ length: 6 }, (_, n) => ({
    id: "t" + n, turnId: "turn" + n, folderId: "store", title: "Task " + (n + 1), branch: "remy/task-" + n, status: "running", loaded: true,
    steps: Array.from({ length: 300 }, (_, i) => i % 3 ? { kind: "tool", text: "rg -n total src/part-" + i + "\n" + "src/cart.ts:12: export function total(items)\n".repeat(12) } : { kind: i ? "assistant" : "user", text: answer }),
  }))
  const state = { harness: true, revision: 1, codex: "ready", claude: "missing", modes: ["ask", "edit"], github: { state: "connected" }, threads,
    folders: [{ id: "store", name: "Store", path: "/Projects/Store", branch: "main", mode: "edit" }] }
  window.webkit.messageHandlers.remyCode = { postMessage: async () => JSON.parse(JSON.stringify(state)) }
  window.__stream = async (kind, ms) => {
    const keys = [], frames = [], cost = []
    let long = 0, bytes = 0, last = performance.now(), running = true
    const events = new PerformanceObserver((list) => { for (const e of list.getEntries()) if (e.name === "keydown") keys.push(e.duration) })
    events.observe({ type: "event", durationThreshold: 16 })
    const tasks = new PerformanceObserver((list) => { long += list.getEntries().length })
    tasks.observe({ type: "longtask" })
    const frame = (t) => { frames.push(t - last); last = t; if (running) requestAnimationFrame(frame) }
    requestAnimationFrame((t) => { last = t; requestAnimationFrame(frame) })
    let pushes = 0
    await new Promise((done) => {
      const end = performance.now() + ms
      const push = async () => {
        if (performance.now() > end) return done()
        const since = state.revision++
        for (const t of threads) {
          const step = t.steps.at(-1)
          t.steps[t.steps.length - 1] = pushes % 50 === 49 ? step : { kind: "assistant", text: (step.kind === "assistant" ? step.text : "") + " word" + pushes }
          if (pushes % 50 === 49) t.steps.push({ kind: "tool", text: "npm test " + pushes + "\nok" })
        }
        const text = JSON.stringify(kind === "updates"
          ? { since, revision: state.revision, threads: threads.map((t) => ({ id: t.id, stepsFrom: t.steps.length - 2, steps: t.steps.slice(-2) })) } : state)
        bytes += text.length
        pushes++
        const start = performance.now()
        window.dispatchEvent(new CustomEvent(kind === "updates" ? "remy:code-update" : "remy:code", { detail: JSON.parse(text) }))
        await null // React draws an update from outside its own events in a microtask.
        cost.push(performance.now() - start)
        setTimeout(push, 40)
      }
      push()
    })
    running = false
    await new Promise((r) => setTimeout(r, 300))
    events.disconnect(); tasks.disconnect()
    const at = (list, p) => { const s = [...list].sort((a, b) => a - b); return s.length ? Math.round(s[Math.min(s.length - 1, Math.floor(s.length * p))] * 10) / 10 : 0 }
    return { pushes, kb: Math.round(bytes / pushes / 1024), push50: at(cost, 0.5), push95: at(cost, 0.95), frame95: at(frames, 0.95), frameMax: at(frames, 1), long, slowKeys: keys.length, keyMax: at(keys, 1) }
  }
}

const { chromium } = await import("playwright")
const bin = [process.env.CHROME, "/usr/local/bin/chromium", "/usr/bin/google-chrome"].find(Boolean)
const browser = await chromium.launch({ executablePath: bin, args: ["--no-sandbox"] })
const results = {}
let failed = false
try {
  for (const kind of ["updates", "snapshots"]) {
    const page = await (await browser.newContext({ viewport: { width: 1080, height: 720 } })).newPage()
    page.on("pageerror", (e) => { failed = true; console.error("page error:", e.message) })
    await page.addInitScript(`localStorage.setItem("remy.dither", "off");\nwindow.__benchProfile = ${JSON.stringify(profile)};\n${brainJs}\n(${mac})()`)
    await page.goto(`http://127.0.0.1:${server.address().port}/index.html`)
    await page.waitForTimeout(1500)
    await page.getByRole("button", { name: "Code", exact: true }).first().click()
    const box = page.getByRole("textbox", { name: "Message" })
    await box.click()
    if (slow > 1) await (await page.context().newCDPSession(page)).send("Emulation.setCPUThrottlingRate", { rate: slow })
    const run = page.evaluate(([kind, ms]) => window.__stream(kind, ms), [kind, seconds * 1000])
    const typed = "keep the footer where it is and check the receipt "
    await box.pressSequentially(typed, { delay: seconds * 700 / typed.length })
    results[kind] = await run
    if (await box.inputValue() !== typed) { failed = true; console.error("typed text was lost") }
    await page.close()
  }
} finally {
  await browser.close()
  server.close()
}
const rows = [
  ["Sent per push", (r) => `${r.kb} KB`], ["Pushes", (r) => r.pushes], ["Work per push, median / p95 (ms)", (r) => `${r.push50} / ${r.push95}`],
  ["Frame gap, p95 / worst (ms)", (r) => `${r.frame95} / ${r.frameMax}`], ["Tasks over 50 ms", (r) => r.long],
  ["Keys slower than 16 ms, of 50 / worst (ms)", (r) => `${r.slowKeys} / ${r.keyMax}`],
]
console.log(`\nCode with six tasks streaming, 300 steps each · ${seconds} s${slow > 1 ? ` · processor held to 1/${slow}` : ""}\n\n| Measure | Small updates | Full snapshots |\n|---|---|---|`)
for (const [name, read] of rows) console.log(`| ${name} | ${read(results.updates)} | ${read(results.snapshots)} |`)
if (failed) process.exit(1)
