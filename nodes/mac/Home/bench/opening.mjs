#!/usr/bin/env node
// Measures how the new app's window opens: the shipped bundle in Chromium and WebKit, over invented data, at his
// window's size. Times are from the start of the page, not of the app: the Mac's own window and web process come first.
//
//   npm run bench:opening                                       build, then 5 runs of each scenario in both browsers
//   npm run bench:opening -- --no-build --dist ../before --json before.json
//   npm run bench:opening -- --browser webkit --only reopen-slow --theme dark --frames out/
//
// Scenarios: "first" has nothing saved but that this home has the new app; "reopen" opens again with what the last open
// left in storage; "-slow" has a Brain that takes 0.6 to 1.8 seconds for each answer; "-offline" can't reach it.
// "drop" loses the link once Home has settled, and measures only from then until after Home has said so.
//
// bare: until the page's own background is up. frame: until the areas are on the left. content: until Home shows a row
// of his. settled: the last time any part of Home moved, grew or came. moved: how often a part already on screen went
// somewhere else, and shift the sum of how far, in px.
import { createServer } from "node:http"
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, extname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { chromium, webkit } from "playwright"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const args = process.argv.slice(2)
const opt = (name, fallback) => { const i = args.indexOf("--" + name); return i < 0 ? fallback : args[i + 1] }
const runs = Number(opt("runs", 5))
const dist = resolve(opt("dist", join(root, "dist")))
const themes = opt("theme", "dark").split(",")
const frames = opt("frames")
const fast = { profile: { mac: 2, reads: { "history.get": 3, "memory.list": 4, "apps.list": 5, "devices.list": 13, "feed.get": 8, "suggestions.get": 13, "tasks.get": 16, "calendar.get": 18, "weather.get": 19 }, whoop: { status: 10, day: 400 } }, core: 12 }
const slow = { profile: { mac: 2, reads: { "history.get": 600, "memory.list": 600, "apps.list": 700, "devices.list": 900, "feed.get": 1400, "suggestions.get": 1800, "tasks.get": 1000, "calendar.get": 1200, "weather.get": 1500 }, whoop: { status: 700, day: 1200 } }, core: 800 }
const scenarios = {
  "first": { ...fast }, "reopen": { ...fast, again: true },
  "first-slow": { ...slow }, "reopen-slow": { ...slow, again: true },
  "reopen-offline": { ...fast, again: true, offline: true },
  "drop": { ...fast, again: true, drop: true },
}
const only = opt("only")?.split(",") ?? Object.keys(scenarios)

const { build } = await import("vite")
if (!args.includes("--no-build")) await build({ root, configFile: join(root, "vite.config.ts"), logLevel: "warn" })
const brainDir = await mkdtemp(join(tmpdir(), "remy-bench-brain-"))
await build({
  root, configFile: join(root, "vite.config.ts"), logLevel: "warn", define: { "process.env.NODE_ENV": '"production"' },
  build: { outDir: brainDir, emptyOutDir: true, copyPublicDir: false, lib: { entry: join(root, "bench/brain.ts"), formats: ["iife"], name: "RemyBenchBrain", fileName: () => "brain.js" } },
})
const brainJs = await readFile(join(brainDir, "brain.js"), "utf8")
await rm(brainDir, { recursive: true, force: true })

const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".json": "application/json", ".woff2": "font/woff2" }
const server = createServer(async (req, res) => {
  const path = join(dist, decodeURIComponent(new URL(req.url, "http://x").pathname))
  try {
    if (!path.startsWith(dist) || !(await stat(path)).isFile()) throw 0
    res.writeHead(200, { "content-type": types[extname(path)] ?? "application/octet-stream" }).end(await readFile(path))
  } catch { res.writeHead(404).end() }
})
await new Promise((r) => server.listen(0, "127.0.0.1", r))
const url = `http://127.0.0.1:${server.address().port}/index.html`

/** In the page, before its own code: where every part of Home is, frame by frame. */
function watch() {
  const r = { bare: null, frame: null, home: null, content: null, settled: 0, moved: 0, shift: 0, moves: [], came: [], sizes: {} }
  window.__opening = r
  try { new PerformanceObserver((l) => { for (const e of l.getEntries()) if (e.name === "first-contentful-paint") r.fcp = e.startTime }).observe({ type: "paint", buffered: true }) } catch {}
  try { r.cls = 0; new PerformanceObserver((l) => { for (const e of l.getEntries()) if (!e.hadRecentInput) r.cls += e.value }).observe({ type: "layout-shift", buffered: true }) } catch {}
  const was = new Map(), names = new Map()
  const nameOf = (el) => {
    const title = el.matches("section") ? el.querySelector("h2,h3")?.textContent : undefined
    return title || el.getAttribute("aria-label")?.slice(0, 40) || el.dataset.morph || el.dataset.item || el.className.toString().split(" ")[0] || el.tagName
  }
  const parts = "[data-home] .day-ask, [data-home] .day-strip, [data-home] .day-column, [data-home] .day-next, [data-home] .day-grid, [data-home] .day-todos, [data-home] section, [data-home] li, [data-home] [data-morph], [data-home] [data-stale-line], [data-home] [role=status], nav, nav button, [data-slot=sidebar] *:is(button, h3), aside button"
  let last = 0
  const look = (t) => {
    // Everything read here is drawn by this frame.
    const body = document.body && getComputedStyle(document.body).backgroundColor, html = getComputedStyle(document.documentElement).backgroundColor
    const clear = (c) => !c || c === "transparent" || c === "rgba(0, 0, 0, 0)"
    if (r.bare === null && !(clear(body) && clear(html))) r.bare = t
    if (r.frame === null && document.querySelector("nav[aria-label], [data-boot]")) r.frame = t
    const home = document.querySelector("[data-home]")
    if (home) {
      r.home ??= t
      const row = r.content === null && home.querySelector("[data-morph]:not(.day-date), li")
      if (row) r.content = t
      const seen = new Set()
      for (const el of document.querySelectorAll(parts)) {
        const box = el.getBoundingClientRect()
        if (!box.width || !box.height) continue
        seen.add(el)
        const old = was.get(el), now = [box.left, box.top, box.width, box.height].map((n) => Math.round(n * 2) / 2)
        was.set(el, now)
        if (!old) { if (t - r.home > 1) { r.came.push([Math.round(t), nameOf(el)]); r.settled = t } continue }
        const by = Math.abs(now[0] - old[0]) + Math.abs(now[1] - old[1])
        // What scrolls by itself inside the day's hours, and a clock's figures, are not the page moving; the hours themselves are.
        if (by >= 1 && !el.parentElement.closest(".day-grid")) { r.moved++; r.shift += by; r.settled = t; r.moves.push([Math.round(t), nameOf(el), Math.round(by)]) }
        else if (Math.abs(now[3] - old[3]) >= 1) r.settled = t
      }
      for (const el of was.keys()) if (!seen.has(el)) { was.delete(el); r.settled = t; r.came.push([Math.round(t), "−" + nameOf(el)]) }
    }
    last = t
    requestAnimationFrame(look)
  }
  requestAnimationFrame(look)
}

const slowCore = (ms) => `(() => { const to = window.webkit.messageHandlers.remy, post = to.postMessage; to.postMessage = (m) => { if (String(m.type).startsWith("core.")) setTimeout(() => post(m), ${ms}); else post(m) } })();`
// The invented day has a dentist at 8:45 AM, so what Home shows depends on the time; --at 8:35 opens it at that time.
const time = opt("at")?.split(":").map(Number)
const clockJs = time ? `{ const Real = Date, by = new Real().setHours(${time[0]}, ${time[1] ?? 0}, 0, 0) - Real.now(); window.Date = class extends Real { constructor(...a) { if (a.length) super(...a); else super(Real.now() + by) } static now() { return Real.now() + by } } }` : ""
const init = ({ profile, core, offline }) => `${clockJs}\nif (window.top === window) { localStorage.setItem("remy.core", "on"); window.__benchProfile = ${JSON.stringify(profile)}; window.__benchCore = true; window.__benchStill = ${!args.includes("--busy")}; (${watch})();\n${brainJs};\n${slowCore(core)}${offline ? '__bench.brain.mode = "offline";' : ""} }`

async function open(context, scenario, wait) {
  const page = await context.newPage()
  page.on("pageerror", (e) => console.error("page error:", e.message))
  await page.addInitScript(init(scenario))
  await page.goto(url, { waitUntil: "commit" })
  await page.waitForTimeout(wait)
  if (scenario.drop) {
    await page.evaluate(() => {
      Object.assign(window.__opening, { settled: 0, moved: 0, shift: 0, cls: 0, moves: [], came: [] })
      window.__bench.brain.mode = "offline"
      window.__bench.push({ type: "connection", state: "connecting", retry_at: Date.now() + 10_000 })
    })
    await page.waitForTimeout(6500)
  }
  return { page, result: await page.evaluate(() => window.__opening) }
}

const size = { width: 1263, height: 686 }
const results = {}
for (const engine of opt("browser", "chromium,webkit").split(",")) {
  const browser = await { chromium, webkit }[engine].launch()
  // A browser's first page is slower than any after it, and WebKit may stop its frames.
  const warm = await browser.newContext({ viewport: size })
  await open(warm, fast, 2500)
  await warm.close()
  for (const theme of themes) for (const name of only) {
    const scenario = scenarios[name], out = []
    const settle = scenario.profile === slow.profile ? 5000 : 2500
    for (let i = 0; i < runs; i++) {
      const film = frames && i === runs - 1 ? join(resolve(frames), `${engine}-${theme}-${name}`) : undefined
      let context = await browser.newContext({ viewport: size, colorScheme: theme })
      if (scenario.again) {
        await (await open(context, { ...fast }, 2500)).page.close({ runBeforeUnload: true })
        await new Promise((r) => setTimeout(r, 300))
        if (film) { const storageState = await context.storageState(); await context.close(); context = await browser.newContext({ viewport: size, colorScheme: theme, storageState, recordVideo: { dir: film, size } }) }
      } else if (film) { await context.close(); context = await browser.newContext({ viewport: size, colorScheme: theme, recordVideo: { dir: film, size } }) }
      if (film) await mkdir(film, { recursive: true })
      const { page, result } = await open(context, scenario, settle)
      if (film) await page.screenshot({ path: join(film, "end.png") })
      out.push(result)
      await context.close()
    }
    results[`${engine} ${theme} ${name}`] = out
  }
  await browser.close()
}
server.close()

const median = (xs) => { const v = xs.filter((x) => typeof x === "number").sort((a, b) => a - b); return v.length ? v[Math.floor((v.length - 1) / 2)] : null }
const keys = ["bare", "fcp", "frame", "home", "content", "settled", "moved", "shift", "cls"]
console.log(`\n| Opening, medians of ${runs} | ${keys.join(" | ")} |\n|---|${keys.map(() => "---:|").join("")}`)
for (const [name, rs] of Object.entries(results)) console.log(`| ${name} | ${keys.map((k) => { const m = median(rs.map((r) => r[k])); return m === null ? "–" : k === "cls" ? m.toFixed(3) : Math.round(m) }).join(" | ")} |`)
if (args.includes("--moves")) for (const [name, rs] of Object.entries(results)) console.log(`\n${name}\n  moved: ${rs.at(-1).moves.map((m) => m.join(" ")).join("; ")}\n  came: ${rs.at(-1).came.map((m) => m.join(" ")).join("; ")}`)
if (opt("json")) await writeFile(opt("json"), JSON.stringify(results, null, 1))
