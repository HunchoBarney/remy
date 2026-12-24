#!/usr/bin/env node
// Measures how fast Remy's Home window shows content: the shipped bundle (dist/) in headless Chromium, in the same
// native mode the Mac's web view runs, against the preview's MockBrain with read latencies from bench/profiles.json.
//
//   npm run bench                     build, then 5 runs of each scenario on the "local" profile
//   npm run bench -- --profile preview --runs 9 --no-build --json after.json
//   npm run bench -- --compare before.json      prints Before | After, the before from an earlier --json run
//   --no-dither turns Home's dither off (headless Chromium draws its WebGL on the CPU)
//
// Scenarios: "first" opens with empty storage (Remy has never shown Home here); "reopen" opens again with what the
// first open left in storage (closing the window drops the web view, so every open is a fresh page); "update" pushes
// one new Needs-you item from the brain on the open page and times it to the row on screen.
import { createServer } from "node:http"
import { readFile, readdir, stat, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, extname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { gzipSync } from "node:zlib"
import { launch } from "./cdp.mjs"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const args = process.argv.slice(2)
const opt = (name, fallback) => { const i = args.indexOf("--" + name); return i < 0 ? fallback : args[i + 1] }
const runs = Number(opt("runs", 5))
const profileName = opt("profile", "local")
const profiles = JSON.parse(await readFile(join(root, "bench/profiles.json"), "utf8"))
const profile = profiles[profileName]
if (!profile) throw new Error(`No profile ${profileName}; have ${Object.keys(profiles).filter((k) => !k.startsWith("_")).join(", ")}`)

const { build } = await import("vite")
if (!args.includes("--no-build")) await build({ root, configFile: join(root, "vite.config.ts"), logLevel: "warn" })
const brainDir = await mkdtemp(join(tmpdir(), "remy-bench-brain-"))
await build({
  root, configFile: join(root, "vite.config.ts"), logLevel: "warn", define: { "process.env.NODE_ENV": '"production"' },
  build: { outDir: brainDir, emptyOutDir: true, copyPublicDir: false, lib: { entry: join(root, "bench/brain.ts"), formats: ["iife"], name: "RemyBenchBrain", fileName: () => "brain.js" } },
})
const brainJs = await readFile(join(brainDir, "brain.js"), "utf8")
const observerJs = await readFile(join(root, "bench/observer.js"), "utf8")
await rm(brainDir, { recursive: true, force: true })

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
const origin = `http://127.0.0.1:${server.address().port}`

const bundle = await bundleStats()
const browser = await launch()
const results = { first: [], reopen: [], update: [] }
try {
  for (let i = 0; i < runs; i++) {
    const first = await openOnce(true)
    results.first.push(first.result)
    await first.page.close()
    const again = await openOnce(false)
    results.reopen.push(again.result)
    results.update.push(await update(again.page))
    await again.page.close()
  }
} finally {
  await browser.close()
  server.close()
}

async function openOnce(clear) {
  const page = await browser.page()
  await page.send("Page.enable")
  await page.send("Runtime.enable")
  page.on("Runtime.exceptionThrown", (e) => console.error("page error:", e.exceptionDetails.exception?.description ?? e.exceptionDetails.text))
  await page.send("Performance.enable")
  if (clear) await page.send("Storage.clearDataForOrigin", { origin, storageTypes: "all" })
  await page.send("Page.addScriptToEvaluateOnNewDocument", { source: `${args.includes("--no-dither") ? 'localStorage.setItem("remy.dither", "off");' : ""}window.__benchProfile = ${JSON.stringify(profile)};\n${observerJs};\n${brainJs}` })
  await page.send("Page.navigate", { url: origin + "/index.html" })
  const deadline = Date.now() + 20_000
  let settled = 0, lastRows = -2
  for (;;) {
    await new Promise((r) => setTimeout(r, 100))
    const r = await evaluate(page, "window.__benchResult && { rows: __benchResult.rows, skeletons: __benchResult.skeletons }")
    const quietRows = r && r.rows === lastRows && r.skeletons === 0
    settled = quietRows ? settled + 100 : 0
    lastRows = r?.rows ?? -2
    if (settled >= 1500 || Date.now() > deadline) break
  }
  const raw = await evaluate(page, "({ r: __benchResult, log: __bench.log })")
  const metrics = Object.fromEntries((await page.send("Performance.getMetrics")).metrics.map((m) => [m.name, m.value]))
  const { r, log } = raw
  const finalRows = r.rows
  const settledAt = (done) => {
    const last = r.rowsAt.findLastIndex((entry) => !done(entry))
    return r.rowsAt[last + 1]?.[0] ?? null
  }
  const completeAt = settledAt(([, rows, sk]) => rows === finalRows && sk === 0)
  const freshAt = settledAt(([, rows, sk, busy]) => rows === finalRows && sk === 0 && busy === 0)
  const out = log.filter((l) => l.dir === "out" && l.type !== "view.rendered")
  return {
    page,
    result: {
      fcp: r.fcp, firstContent: r.firstContent, complete: completeAt, fresh: freshAt, rows: finalRows, skeletonWhere: r.skeletonWhere,
      skeletonMs: Math.round(r.skeletonMs), skeletonFrom: r.skeletonFirst, skeletonTo: r.skeletonLast,
      requests: out.length, order: out.map((l) => l.type),
      busyUntil: r.longTasks.reduce((a, [s, d]) => Math.max(a, s + d), 0), longTaskMs: r.longTasks.reduce((a, [, d]) => a + d, 0),
      scriptMs: Math.round(metrics.ScriptDuration * 1000), stale: r.stale, log: log.map((l) => `${Math.round(l.t)} ${l.dir} ${l.type}`),
      feed: r.sections.feed ?? null, task: r.sections.task ?? null, event: r.sections.event ?? null, suggestion: r.sections.suggestion ?? null,
    },
  }
}

async function update(page) {
  const marker = `bench-${Date.now()}`
  const t = await evaluate(page, `(() => new Promise((resolve) => {
    const scroller = document.querySelector('.overflow-y-auto')
    const top = scroller?.scrollTop ?? 0
    const feed = __bench.brain.data.feed
    const shown = feed.find((f) => document.querySelector('[data-morph="detail-feed-' + f.id + '"]')) ?? feed[0]
    const item = { ...shown, id: ${JSON.stringify(marker)}, at: Date.now() }
    __bench.brain.data.feed = [item, ...feed]
    const start = performance.now()
    __bench.push({ type: "feed", items: __bench.brain.feedItems() })
    const look = () => {
      const row = document.querySelector('[data-morph="detail-feed-' + ${JSON.stringify(marker)} + '"]')
      if (row) resolve({ ms: Math.round(performance.now() - start), scrollKept: (scroller?.scrollTop ?? 0) === top })
      else if (performance.now() - start > 5000) resolve({ ms: null, scrollKept: null })
      else requestAnimationFrame(look)
    }
    requestAnimationFrame(look)
  }))()`)
  return t
}

async function evaluate(page, expression) {
  const { result, exceptionDetails } = await page.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })
  if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text)
  return result.value
}

async function bundleStats() {
  const html = await readFile(join(dist, "index.html"), "utf8")
  const entry = [...html.matchAll(/(?:src|href)="\.\/(assets\/[^"]+\.(?:js|css))"/g)].map((m) => m[1])
  const files = await readdir(join(dist, "assets"))
  const size = async (f) => { const b = await readFile(join(dist, f)); return { raw: b.length, gz: gzipSync(b).length } }
  const sum = async (list) => (await Promise.all(list.map(size))).reduce((a, b) => ({ raw: a.raw + b.raw, gz: a.gz + b.gz }), { raw: 0, gz: 0 })
  return { entry: await sum(entry), allJs: await sum(files.filter((f) => f.endsWith(".js")).map((f) => "assets/" + f)), entryFiles: entry }
}

const compare = opt("compare")
const before = compare ? JSON.parse(await readFile(compare, "utf8")) : null
const median = (xs) => { const v = xs.filter((x) => typeof x === "number").sort((a, b) => a - b); return v.length ? v[Math.floor((v.length - 1) / 2)] : null }
const p = (xs, k) => median(xs.map((x) => x[k]))
const kb = (n) => `${(n / 1024).toFixed(0)} KB`
const table = (b, rs) => [
  ["JS and CSS loaded before first paint (raw / gzip)", `${kb(b.entry.raw)} / ${kb(b.entry.gz)}`],
  ["All JS (raw)", kb(b.allJs.raw)],
  ...["first", "reopen"].flatMap((s) => [
    [`${s}: first paint (FCP)`, p(rs[s], "fcp")],
    [`${s}: first content row (any)`, p(rs[s], "firstContent")],
    [`${s}: Needs you rows`, p(rs[s], "feed")],
    [`${s}: suggestion cards`, p(rs[s], "suggestion")],
    [`${s}: To do rows`, p(rs[s], "task")],
    [`${s}: Today events`, p(rs[s], "event")],
    [`${s}: complete (no skeleton, all rows)`, p(rs[s], "complete")],
    [`${s}: fresh from the brain everywhere`, p(rs[s], "fresh")],
    [`${s}: skeleton on screen`, p(rs[s], "skeletonMs")],
    [`${s}: main thread busy until`, p(rs[s], "busyUntil")],
    [`${s}: script time`, p(rs[s], "scriptMs")],
    [`${s}: requests sent on open`, p(rs[s], "requests")],
  ]),
  ["update: brain push → row on screen", p(rs.update, "ms")],
  ["update: scroll position kept", rs.update.every((u) => u.scrollKept) ? "yes" : "no"],
]
const rows = table(bundle, results)
console.log(`\nRemy Home open benchmark · profile ${profileName} · ${runs} runs · medians in ms\n`)
if (before) {
  const was = table(before.bundle, before.results)
  console.log("| Measure | Before | After |\n|---|---|---|")
  rows.forEach(([k, v], i) => console.log(`| ${k} | ${was[i][1] ?? "–"} | ${v ?? "–"} |`))
} else {
  console.log("| Measure | Value |\n|---|---|")
  for (const [k, v] of rows) console.log(`| ${k} | ${v ?? "–"} |`)
}
console.log(`\nRequest order on reopen: ${results.reopen[0].order.join(" → ")}`)
const json = opt("json")
if (json) await (await import("node:fs/promises")).writeFile(json, JSON.stringify({ profile: profileName, profileValues: profile, bundle, results }, null, 2))
