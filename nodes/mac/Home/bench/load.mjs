#!/usr/bin/env node
// Measures what Remy's Home window costs to keep open: CPU, memory, wakeups, frames and running animations, idle and
// in each main view, in Chromium and WebKit (Playwright), in the same native mode the Mac's web view runs, against the
// preview's MockBrain (bench/brain.ts) with the "local" read timings. Synthetic data only.
//
//   npm run bench:load                                  build, then every scenario in chromium and webkit, 3 runs
//   npm run bench:load -- --browser chromium --runs 1 --only idle --no-build --json out.json
//   npm run bench:load -- --compare before.json         prints Before | After from an earlier --json run
//   npm run bench:load -- --soak 30 --browser chromium  30 minutes idle, heap and memory every minute
//   npm run bench:load -- --dist ../before-dist --no-build  measures another build of Home, for before/after
//   --no-dither turns Home's dither off, to see what everything else costs
//   npm run bench:load -- --guard                       CI: fails if anything wakes the page while hidden
//
// CPU and memory are the whole browser process tree (UI, renderer or WebContent, GPU, network), read from /proc, so
// this runs on Linux. Headless Chromium draws WebGL on the CPU (SwiftShader), so the dither's GPU work shows up as
// CPU here; WebKit's headless WebGL may differ. Native Mac numbers (Energy Impact, GPU, idle wakeups) come from the
// Mac lane, not from here. "Hidden" is emulated in the page (see bench/probe.js).
import { createServer } from "node:http"
import { readFile, readdir, stat, mkdtemp, rm, writeFile } from "node:fs/promises"
import { existsSync, readFileSync, readdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, extname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { gzipSync } from "node:zlib"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const args = process.argv.slice(2)
const opt = (name, fallback) => { const i = args.indexOf("--" + name); return i < 0 ? fallback : args[i + 1] }
const flag = (name) => args.includes("--" + name)
const guard = flag("guard")
const runs = Number(opt("runs", guard ? 1 : 3))
const browsers = (opt("browser", guard ? "chromium" : "chromium,webkit")).split(",")
const only = opt("only", "")
const soak = Number(opt("soak", 0))
const settleMs = Number(opt("settle", 6000))
const windowMs = Number(opt("window", guard ? 8000 : 15000))
const profile = JSON.parse(await readFile(join(root, "bench/profiles.json"), "utf8")).local

const { build } = await import("vite")
if (!flag("no-build")) await build({ root, configFile: join(root, "vite.config.ts"), logLevel: "warn" })
const brainDir = await mkdtemp(join(tmpdir(), "remy-load-brain-"))
await build({
  root, configFile: join(root, "vite.config.ts"), logLevel: "warn", define: { "process.env.NODE_ENV": '"production"' },
  build: { outDir: brainDir, emptyOutDir: true, copyPublicDir: false, lib: { entry: join(root, "bench/brain.ts"), formats: ["iife"], name: "RemyBenchBrain", fileName: () => "brain.js" } },
})
const brainJs = await readFile(join(brainDir, "brain.js"), "utf8")
const probeJs = await readFile(join(root, "bench/probe.js"), "utf8")
await rm(brainDir, { recursive: true, force: true })

const dist = resolve(opt("dist", join(root, "dist")))
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".json": "application/json", ".woff2": "font/woff2" }
const server = createServer(async (req, res) => {
  const path = join(dist, decodeURIComponent(new URL(req.url, "http://x").pathname))
  try {
    if (!path.startsWith(dist) || !(await stat(path)).isFile()) throw 0
    res.writeHead(200, { "content-type": types[extname(path)] ?? "application/octet-stream" }).end(await readFile(path))
  } catch { res.writeHead(404).end() }
})
await new Promise((r) => server.listen(0, "127.0.0.1", r))
const origin = "http://127.0.0.1:" + server.address().port

// ---- the browser process tree, from /proc ----
const tick = 100
function descendants(pid) {
  const kids = new Map()
  for (const d of readdirSync("/proc")) {
    if (!/^\d+$/.test(d)) continue
    try {
      const stat = readFileSync("/proc/" + d + "/stat", "utf8")
      const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1])
      if (!kids.has(ppid)) kids.set(ppid, [])
      kids.get(ppid).push(Number(d))
    } catch {}
  }
  const out = [], todo = [pid]
  while (todo.length) for (const k of kids.get(todo.pop()) ?? []) { out.push(k); todo.push(k) }
  return out
}
function sample() {
  const pids = new Map()
  for (const pid of descendants(process.pid)) {
    try {
      const stat = readFileSync("/proc/" + pid + "/stat", "utf8")
      if (stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")")) === "esbuild") continue
      const f = stat.slice(stat.lastIndexOf(")") + 2).split(" ")
      const rollup = readFileSync("/proc/" + pid + "/smaps_rollup", "utf8").match(/^Pss:\s+(\d+)/m)
      let switches = 0
      for (const t of readdirSync("/proc/" + pid + "/task")) {
        const s = readFileSync("/proc/" + pid + "/task/" + t + "/status", "utf8")
        switches += Number(s.match(/^voluntary_ctxt_switches:\s+(\d+)/m)?.[1] ?? 0) + Number(s.match(/^nonvoluntary_ctxt_switches:\s+(\d+)/m)?.[1] ?? 0)
      }
      pids.set(pid, { cpu: (Number(f[11]) + Number(f[12])) / tick, pss: rollup ? Number(rollup[1]) * 1024 : 0, switches })
    } catch {}
  }
  return { at: performance.now(), pids, pss: [...pids.values()].reduce((a, p) => a + p.pss, 0) }
}
/** CPU seconds and context switches between two samples, over the processes alive in both. */
function between(s0, s1) {
  let cpu = 0, switches = 0
  for (const [pid, b] of s1.pids) {
    const a = s0.pids.get(pid)
    if (!a) continue
    cpu += b.cpu - a.cpu
    switches += b.switches - a.switches
  }
  return { cpu, switches }
}

// ---- scenarios ----
const nav = (page, label) => page.getByRole("button", { name: label, exact: true }).first().click()
const wheel = async (page, ms, selector) => {
  const box = await page.locator(selector).first().boundingBox().catch(() => null)
  if (box) await page.mouse.move(box.x + box.width / 2, box.y + Math.min(box.height / 2, 300))
  const end = Date.now() + ms
  for (let dy = 240; Date.now() < end; dy = -dy) { await page.mouse.wheel(0, dy); await page.waitForTimeout(250) }
}
const view = (label, act) => async (page, measure) => {
  const active = await measure("active", async () => { await nav(page, label); await act?.(page) })
  const settled = await measure("settled")
  return { active, settled }
}
const scenarios = {
  "idle-visible": async (_page, measure) => ({ idle: await measure("idle") }),
  "idle-blurred": async (page, measure) => { await page.evaluate(() => __load.set("blurred")); return { idle: await measure("idle") } },
  "idle-hidden": async (page, measure) => {
    await page.evaluate(() => __load.set("hidden"))
    // Past the 15 s answer timers of the requests Home sent on opening (client.ts ANSWER_MS): those are one-offs.
    await page.waitForTimeout(Math.max(1000, 16_000 - settleMs))
    return { idle: await measure("idle") }
  },
  "idle-reduce-motion": async (_page, measure) => ({ idle: await measure("idle") }),
  // Focused and visible with nothing on Home that moves: no running work, no countdown, the dither off. Only the
  // blinks and the idle glance are left, and they run as Web Animations, so the page itself should ask for no frames.
  "idle-still": async (_page, measure) => ({ idle: await measure("idle") }),
  "home": async (page, measure) => ({ active: await measure("active", () => wheel(page, windowMs - 500, "main .overflow-y-auto, .overflow-y-auto")), settled: await measure("settled") }),
  "chat": view("Chat", async (page) => {
    const box = page.getByRole("textbox", { name: "Ask Remy" }).last()
    await box.click()
    await box.pressSequentially("What is on my calendar tomorrow?", { delay: 40 })
    await page.keyboard.press("Enter")
  }),
  "calendar": view("Calendar", (page) => wheel(page, windowMs - 2000, "[data-slot=time-grid], .overflow-y-auto")),
  "notes-graph": view("Notes & Memory", async (page) => { await page.getByRole("tab", { name: "Memory" }).click().catch(() => {}) }),
  "code": view("Code"),
  "bots": view("Bots", (page) => page.getByText("Brief writer").first().waitFor({ timeout: 5000 })),
}
const hiddenGuard = ["idle-hidden", "notes-graph-hidden"]
const guarded = [...hiddenGuard, "idle-reduce-motion", "idle-still"]
scenarios["notes-graph-hidden"] = async (page, measure) => {
  await nav(page, "Notes & Memory"); await page.getByRole("tab", { name: "Memory" }).click().catch(() => {})
  // Past the 15 s answer timer each request Notes sent on opening sets (client.ts ANSWER_MS): those are one-offs.
  await page.waitForTimeout(16_000)
  await page.evaluate(() => __load.set("hidden")); await page.waitForTimeout(1000)
  return { idle: await measure("idle") }
}

async function run(engine, browserType, name) {
  const executablePath = engine === "chromium" ? process.env.CHROME : undefined
  const browser = await browserType.launch({ executablePath })
  try {
    const context = await browser.newContext({ viewport: { width: 1080, height: 720 }, deviceScaleFactor: 2, reducedMotion: name === "idle-reduce-motion" ? "reduce" : "no-preference" })
    const page = await context.newPage()
    const errors = []
    page.on("pageerror", (e) => errors.push(e.message))
    const cdp = engine === "chromium" ? await context.newCDPSession(page) : null
    if (cdp) await cdp.send("Performance.enable")
    await page.addInitScript((flag("no-dither") || name === "idle-still" ? 'localStorage.setItem("remy.dither", "off");\n' : "") + (name === "idle-still" ? "window.__benchStill = true;\n" : "") + probeJs + "\nwindow.__benchProfile = " + JSON.stringify(profile) + ";\nwindow.__benchNotes = true;\nwindow.__benchBots = true;\n" + brainJs)
    await page.goto(origin + "/index.html")
    await page.waitForTimeout(settleMs)
    const metrics = async () => cdp ? Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics.map((m) => [m.name, m.value])) : {}
    const measure = async (label, act) => {
      await page.evaluate(() => __load.reset())
      const m0 = await metrics(), s0 = sample(), t0 = Date.now()
      if (act) await act()
      const rest = windowMs - (Date.now() - t0)
      if (rest > 0) await page.waitForTimeout(rest)
      const s1 = sample(), m1 = await metrics()
      const r = await page.evaluate(() => __load.read())
      const sec = (s1.at - s0.at) / 1000
      const d = between(s0, s1)
      const fired = r.fired.timeout + r.fired.interval + r.fired.raf + r.fired.idle
      return {
        label, seconds: +sec.toFixed(1),
        cpu: +(100 * d.cpu / sec).toFixed(1),
        pssMB: +(s1.pss / 2 ** 20).toFixed(0),
        osWakeups: Math.round(d.switches / sec),
        jsWakeups: +(fired / sec).toFixed(1),
        rafPerSec: +(r.fired.raf / sec).toFixed(1),
        timersPerSec: +((r.fired.timeout + r.fired.interval) / sec).toFixed(1),
        heldRaf: r.heldRaf, running: r.running, infinite: r.infinite, infiniteNames: r.infiniteNames, top: r.top, nodes: r.nodes,
        ...(cdp ? {
          scriptMs: Math.round(1000 * (m1.ScriptDuration - m0.ScriptDuration)), taskMs: Math.round(1000 * (m1.TaskDuration - m0.TaskDuration)),
          layouts: m1.LayoutCount - m0.LayoutCount, styles: m1.RecalcStyleCount - m0.RecalcStyleCount, heapMB: +(m1.JSHeapUsedSize / 2 ** 20).toFixed(1),
        } : {}),
      }
    }
    const result = await scenarios[name](page, measure)
    return { ...result, errors: errors.slice(0, 3) }
  } finally { await browser.close() }
}

async function runSoak(engine, browserType, minutes) {
  const browser = await browserType.launch({ executablePath: engine === "chromium" ? process.env.CHROME : undefined })
  const out = []
  try {
    const context = await browser.newContext({ viewport: { width: 1080, height: 720 }, deviceScaleFactor: 2 })
    const page = await context.newPage()
    const cdp = engine === "chromium" ? await context.newCDPSession(page) : null
    if (cdp) await cdp.send("Performance.enable")
    await page.addInitScript((flag("no-dither") ? 'localStorage.setItem("remy.dither", "off");\n' : "") + probeJs + "\nwindow.__benchProfile = " + JSON.stringify(profile) + ";\nwindow.__benchNotes = true;\nwindow.__benchBots = true;\n" + brainJs)
    await page.goto(origin + "/index.html")
    await page.waitForTimeout(settleMs)
    for (let m = 0; m <= minutes; m++) {
      if (m) await page.waitForTimeout(60_000)
      if (cdp) await cdp.send("HeapProfiler.collectGarbage")
      const s = sample()
      const met = cdp ? Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics.map((x) => [x.name, x.value])) : {}
      const row = { minute: m, pssMB: +(s.pss / 2 ** 20).toFixed(1), heapMB: met.JSHeapUsedSize ? +(met.JSHeapUsedSize / 2 ** 20).toFixed(2) : null, nodes: met.Nodes ?? null, listeners: met.JSEventListeners ?? null }
      out.push(row)
      console.error("soak", engine, JSON.stringify(row))
    }
  } finally { await browser.close() }
  return out
}

async function bundleStats() {
  const html = await readFile(join(dist, "index.html"), "utf8")
  const entry = [...html.matchAll(/(?:src|href)="\.\/(assets\/[^"]+\.(?:js|css))"/g)].map((m) => m[1])
  const files = await readdir(join(dist, "assets"))
  const size = async (f) => { const b = await readFile(join(dist, f)); return { raw: b.length, gz: gzipSync(b).length } }
  const sum = async (list) => (await Promise.all(list.map(size))).reduce((a, b) => ({ raw: a.raw + b.raw, gz: a.gz + b.gz }), { raw: 0, gz: 0 })
  return { entry: await sum(entry), entryJs: await sum(entry.filter((f) => f.endsWith(".js"))), allJs: await sum(files.filter((f) => f.endsWith(".js")).map((f) => "assets/" + f)), entryFiles: entry }
}

const { chromium, webkit } = await import("playwright")
const engines = { chromium, webkit }
const results = {}
let failed = false
try {
  if (soak) for (const engine of browsers) results["soak-" + engine] = await runSoak(engine, engines[engine], soak)
  else for (const engine of browsers) {
    const names = Object.keys(scenarios).filter((name) => only ? only.split(",").some((o) => name.includes(o)) : !guard || guarded.includes(name))
    const measureAll = async (name) => {
      for (let i = 0; i < runs; i++) {
        const r = await run(engine, engines[engine], name)
        ;(results[engine + " " + name] ??= []).push(r)
        console.error(engine, name, i + 1, JSON.stringify(Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v?.cpu !== undefined ? { cpu: v.cpu, js: v.jsWakeups, raf: v.rafPerSec, inf: v.infinite } : v]))))
      }
    }
    // The budget counts each page's own timers and frames, so its pages can wait side by side. CPU and memory can't be told apart then.
    if (guard) {
      await Promise.all(names.map(measureAll))
      console.log("The pages ran side by side, so CPU, PSS and OS wakeups below cover all of them.\n")
    } else for (const name of names) await measureAll(name)
  }
} finally { server.close() }

const bundle = await bundleStats()
const median = (xs) => { const v = xs.filter((x) => typeof x === "number").sort((a, b) => a - b); return v.length ? v[Math.floor((v.length - 1) / 2)] : null }
const kb = (n) => (n / 1024).toFixed(0) + " KB"
function rows(res, b) {
  const out = [["Initial JS+CSS (raw / gzip)", kb(b.entry.raw) + " / " + kb(b.entry.gz)], ["Initial JS gzip", kb(b.entryJs.gz)], ["All JS (raw / gzip)", kb(b.allJs.raw) + " / " + kb(b.allJs.gz)]]
  for (const [key, list] of Object.entries(res)) {
    if (key.startsWith("soak")) {
      const first = list[1] ?? list[0], last = list.at(-1)
      out.push([key + " PSS MB (min 1 → " + last.minute + ")", first.pssMB + " → " + last.pssMB])
      if (last.heapMB !== null) out.push([key + " JS heap MB after GC", first.heapMB + " → " + last.heapMB])
      continue
    }
    for (const phase of Object.keys(list[0]).filter((k) => k !== "errors")) {
      const m = (f) => median(list.map((r) => r[phase][f]))
      const cells = ["cpu % " + m("cpu"), "PSS " + m("pssMB") + " MB", "os wakeups/s " + m("osWakeups"), "js wakeups/s " + m("jsWakeups"), "rAF/s " + m("rafPerSec"), "infinite anims " + m("infinite")]
      if (m("heapMB") !== null) cells.push("heap " + m("heapMB") + " MB", "script " + m("scriptMs") + " ms")
      out.push([key + " · " + phase, cells.join(" · ")])
    }
  }
  return out
}
const compare = opt("compare")
const now = rows(results, bundle)
if (compare) {
  const before = JSON.parse(await readFile(compare, "utf8"))
  const was = Object.fromEntries(rows(before.results, before.bundle))
  console.log("| Measure | Before | After |\n|---|---|---|")
  for (const [k, v] of now) console.log("| " + k + " | " + (was[k] ?? "–") + " | " + v + " |")
} else {
  console.log("| Measure | Value |\n|---|---|")
  for (const [k, v] of now) console.log("| " + k + " | " + v + " |")
}
const json = opt("json")
if (json) await writeFile(json, JSON.stringify({ bundle, results, settleMs, windowMs, runs }, null, 2))

if (guard) {
  const budget = JSON.parse(await readFile(join(root, "bench/budget.json"), "utf8"))
  const problems = []
  if (bundle.entryJs.gz > budget.initialJsGzipBytes) problems.push("initial JS is " + bundle.entryJs.gz + " bytes gzip, over the " + budget.initialJsGzipBytes + " budget")
  for (const name of hiddenGuard) for (const r of results["chromium " + name] ?? []) {
    const w = r.idle
    if (w.jsWakeups > budget.hiddenJsWakeupsPerSec) problems.push(name + ": " + w.jsWakeups + " JS wakeups/s while hidden (budget " + budget.hiddenJsWakeupsPerSec + "): " + JSON.stringify(w.top))
  }
  for (const r of results["chromium idle-still"] ?? []) {
    const w = r.idle
    if (w.rafPerSec > budget.stillFramesPerSec || w.infinite > 0) problems.push("Still Home: " + w.rafPerSec + " frames/s (budget " + budget.stillFramesPerSec + ") and " + w.infinite + " endless animations (" + w.infiniteNames.join(", ") + ") with nothing moving: " + JSON.stringify(w.top))
  }
  for (const r of results["chromium idle-reduce-motion"] ?? []) {
    const w = r.idle
    if (w.rafPerSec > budget.reduceMotionFramesPerSec || w.infinite > 0) problems.push("Reduce Motion: " + w.rafPerSec + " frames/s (budget " + budget.reduceMotionFramesPerSec + ") and " + w.infinite + " endless animations (" + w.infiniteNames.join(", ") + ") while idle: " + JSON.stringify(w.top))
  }
  if (problems.length) { console.error("\nResource budget failed:\n- " + problems.join("\n- ")); failed = true }
  else console.error("\nResource budget passed.")
}
process.exit(failed ? 1 : 0)
