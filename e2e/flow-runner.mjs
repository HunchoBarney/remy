import { readdirSync } from "node:fs"
import { basename, join, relative } from "node:path"
import { pathToFileURL } from "node:url"
import { repo } from "./lib/cloud.mjs"
import { startPool } from "./lib/pool.mjs"
import { saveFailureShot, validateState } from "./lib/visual.mjs"

const FLOWS_DIR = join(repo, "e2e/flows")
const SHOTS_DIR = join(repo, "e2e/shots/flows")
const BASELINES_DIR = join(repo, "e2e/baselines/flows")

function parseArgs(argv) {
  const value = (names) => {
    for (const name of names) {
      const idx = argv.indexOf(name)
      if (idx >= 0 && idx + 1 < argv.length) return argv[idx + 1]
      const eq = argv.find((arg) => arg.startsWith(name + "="))
      if (eq) return eq.slice(name.length + 1)
    }
    return undefined
  }
  const has = (...names) => names.some((name) => argv.includes(name))
  const concurrencyRaw = value(["--concurrency", "-c"])
  return {
    concurrency: concurrencyRaw ? Math.max(1, Number(concurrencyRaw)) : 4,
    filter: value(["--filter", "-f"]),
    visualCheck: has("--visual-check"),
    updateBaselines: has("--update-baselines"),
    saveShots: has("--shots"),
    noBuild: has("--no-build") || Boolean(process.env.REMY_RIG_NO_BUILD),
    headed: has("--headed"),
    json: has("--json"),
    help: has("--help", "-h"),
  }
}

function usage() {
  console.log(`Remy warm-pool UI flow & visual-diff runner

Usage:
  node e2e/flow-runner.mjs [options]
  cd e2e && npm run flows -- [options]

Options:
  -c, --concurrency <N>   Max concurrent flows against the warm pool (default: 4)
  -f, --filter <text>     Only run flows whose name or filename matches <text>
  --visual-check          Compare captured PNGs against e2e/baselines/flows/
  --update-baselines      Capture and write PNG baselines to e2e/baselines/flows/
  --shots                 Save PNG screenshots of all validated states to e2e/shots/flows/
  --no-build              Reuse cached Home, Brain, and jarvis-keys builds in e2e/.cache/
  --headed                Show Chromium browser windows instead of running headless
  --json                  Print machine-readable JSON summary at the end
  -h, --help              Show this help`)
}

async function discoverFlows(filter) {
  const files = readdirSync(FLOWS_DIR)
    .filter((name) => name.endsWith(".flow.mjs"))
    .sort()
  const discovered = []
  for (const file of files) {
    const full = join(FLOWS_DIR, file)
    const mod = await import(pathToFileURL(full).href)
    const base = basename(file, ".flow.mjs")
    const entries = Array.isArray(mod.flows)
      ? mod.flows
      : [{ name: mod.name ?? base, description: mod.description ?? "", run: mod.run ?? mod.default }]
    for (const entry of entries) {
      if (typeof entry.run !== "function") continue
      const fullName = entry.name || base
      if (filter && !fullName.toLowerCase().includes(filter.toLowerCase()) && !file.toLowerCase().includes(filter.toLowerCase())) continue
      discovered.push({ file, name: fullName, description: entry.description ?? "", run: entry.run })
    }
  }
  return discovered
}

const fmtSec = (ms) => (ms / 1000).toFixed(2) + "s"

export async function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv)
  if (opts.help) {
    usage()
    return 0
  }

  const totalStart = performance.now()
  const flows = await discoverFlows(opts.filter)
  if (flows.length === 0) {
    console.error("No flows matched in " + relative(repo, FLOWS_DIR))
    return 1
  }

  const pool = await startPool({
    headless: !opts.headed,
    noBuild: opts.noBuild,
  })

  const cleanup = async () => { await pool.stop().catch(() => {}) }
  process.once("SIGINT", async () => { await cleanup(); process.exit(130) })
  process.once("SIGTERM", async () => { await cleanup(); process.exit(143) })

  const { buildMs, cloudMs, browserMs, readyMs } = pool.timings
  if (!opts.json) {
    console.log(
      `Warm pool ready in ${fmtSec(readyMs)} (build: ${fmtSec(buildMs)}, cloud: ${fmtSec(cloudMs)}, browser: ${fmtSec(browserMs)}) · running ${flows.length} flow${flows.length === 1 ? "" : "s"} (concurrency ${Math.min(opts.concurrency, flows.length)})
`
    )
  }

  const flowsStart = performance.now()
  let results
  try {
    results = await pool.runFlows(flows, {
      concurrency: opts.concurrency,
      runner: async (flow) => {
        const t0 = performance.now()
        const sessions = []
        const states = []
        const steps = []
        let lastMark = performance.now()
        let error = null
        let errorShot = null

        const ctx = {
          pool,
          async createSession(sessionOpts) {
            const session = await pool.createSession(sessionOpts)
            sessions.push(session)
            lastMark = performance.now()
            return session
          },
          async step(label, fn) {
            const s0 = performance.now()
            try {
              const out = await fn()
              steps.push({ label, ms: Math.round(performance.now() - s0), ok: true })
              return out
            } catch (err) {
              steps.push({ label, ms: Math.round(performance.now() - s0), ok: false })
              throw err
            }
          },
          async checkState(session, stateName, stateOpts = {}) {
            const now = performance.now()
            const stepMs = Math.round(now - lastMark)
            const verdict = await validateState(session, stateName, {
              flowName: flow.name,
              shotsDir: SHOTS_DIR,
              baselinesDir: BASELINES_DIR,
              visualCheck: opts.visualCheck,
              updateBaselines: opts.updateBaselines,
              saveShots: opts.saveShots,
              stepMs,
              ...stateOpts,
            })
            states.push(verdict)
            lastMark = performance.now()
            if (!verdict.ok) {
              throw new Error(`State "${stateName}" failed: ${verdict.failures.join("; ")}`)
            }
            return verdict
          },
        }

        try {
          await flow.run(ctx)
        } catch (err) {
          error = err
          const lastSession = sessions.at(-1)
          if (lastSession && !states.some((s) => !s.ok && s.visual?.failPath)) {
            errorShot = await saveFailureShot(lastSession.page, flow.name, "uncaught", SHOTS_DIR)
          }
        } finally {
          await Promise.all(sessions.map((s) => s.close()))
        }

        const durationMs = Math.round(performance.now() - t0)
        const sessionBootMs = sessions.reduce((sum, s) => sum + s.bootMs, 0)
        const passed = !error && states.every((s) => s.ok)
        const visualStats = {
          matched: states.filter((s) => s.visual?.status === "match").length,
          mismatched: states.filter((s) => s.visual?.status === "mismatch").length,
          updated: states.filter((s) => s.visual?.status === "updated").length,
          noBaseline: states.filter((s) => s.visual?.status === "no-baseline").length,
        }

        const result = {
          name: flow.name,
          file: flow.file,
          passed,
          durationMs,
          sessionBootMs,
          statesCount: states.length,
          states,
          steps,
          visualStats,
          error: error ? (error.stack ?? String(error)) : null,
          errorMessage: error ? (error.message ?? String(error)) : null,
          errorShot,
        }

        if (!opts.json) {
          const mark = passed ? "✓" : "✗"
          const visualNote = opts.updateBaselines
            ? `, ${visualStats.updated} baselines saved`
            : opts.visualCheck
              ? `, visual: ${visualStats.matched} match/${visualStats.mismatched} diff/${visualStats.noBaseline} new`
              : ""
          console.log(`  ${mark} ${flow.name.padEnd(22)} ${fmtSec(durationMs).padStart(7)}  (session ${sessionBootMs}ms, ${states.length} states${visualNote})`)
          if (!passed) {
            console.log(`      Error: ${result.errorMessage}`)
            const shot = states.find((s) => !s.ok)?.visual?.failPath ?? states.find((s) => !s.ok)?.visual?.diffPath ?? errorShot
            if (shot) console.log(`      Shot:  ${relative(repo, shot)}`)
          }
        }
        return result
      },
    })
  } finally {
    await pool.stop()
  }

  const flowsMs = Math.round(performance.now() - flowsStart)
  const totalMs = Math.round(performance.now() - totalStart)
  const passedFlows = results.filter((r) => r.passed).length
  const failedFlows = results.length - passedFlows
  const totalStates = results.reduce((sum, r) => sum + r.statesCount, 0)
  const passedStates = results.reduce((sum, r) => sum + r.states.filter((s) => s.ok).length, 0)
  const totalMismatches = results.reduce((sum, r) => sum + r.visualStats.mismatched, 0)
  const totalMatched = results.reduce((sum, r) => sum + r.visualStats.matched, 0)
  const totalUpdated = results.reduce((sum, r) => sum + r.visualStats.updated, 0)

  const summary = {
    passed: failedFlows === 0,
    flowsPassed: passedFlows,
    flowsFailed: failedFlows,
    totalFlows: results.length,
    statesPassed: passedStates,
    totalStates,
    visual: { matched: totalMatched, mismatched: totalMismatches, updated: totalUpdated },
    timings: { ...pool.timings, flowsMs, totalMs },
    results: results.map(({ states, ...rest }) => ({
      ...rest,
      states: states.map(({ name, ok, stepMs, auditMs, failures, visual }) => ({ name, ok, stepMs, auditMs, failures, visual })),
    })),
  }

  if (opts.json) {
    console.log(JSON.stringify(summary, null, 2))
  } else {
    console.log("")
    console.log(`Summary: ${passedFlows}/${results.length} flows passed · ${passedStates}/${totalStates} UI states validated`)
    if (opts.visualCheck) console.log(`Visual:  ${totalMatched} matched · ${totalMismatches} mismatched`)
    if (opts.updateBaselines) console.log(`Visual:  ${totalUpdated} baselines updated in ${relative(repo, BASELINES_DIR)}`)
    console.log(`Timing:  pool ${fmtSec(readyMs)} + flows ${fmtSec(flowsMs)} = ${fmtSec(totalMs)} total wall-clock`)
  }

  return failedFlows === 0 ? 0 : 1
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const code = await main()
  process.exit(code)
}
