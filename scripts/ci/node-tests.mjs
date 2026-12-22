// Runs a check's node:test files, several at once, with the slowest files shared between processes. It prints failures
// and a summary instead of every line the tests log.
//   node scripts/ci/node-tests.mjs brain [test/one.test.ts ...]
import { spawn } from "node:child_process"
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs"
import { availableParallelism, tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { checks } from "./checks.mjs"
import { quarantined } from "./quarantine.mjs"

const here = dirname(fileURLToPath(import.meta.url))

function runPart({ cwd, file, part, parts, flaky, idleMs, stuckMs, scratch, n }) {
  const report = join(scratch, `${n}.jsonl`), count = join(scratch, `${n}.count`)
  const started = Date.now()
  // Set when these tests run inside other node:test tests, where it would silence the reporter.
  const { NODE_TEST_CONTEXT: _, ...env } = process.env
  return new Promise((done) => {
    const child = spawn(process.execPath, ["--experimental-transform-types", "--no-warnings", "--import", pathToFileURL(join(here, "node-tests-hook.mjs")).href,
      `--test-reporter=${pathToFileURL(join(here, "node-tests-reporter.mjs")).href}`, `--test-reporter-destination=${report}`, file],
    { cwd, env: { NODE_COMPILE_CACHE: join(tmpdir(), "remy-node-compile-cache"), ...env, REMY_TEST_RUN: JSON.stringify({ part, parts, flaky, count, idleMs, stuckMs }) }, stdio: ["ignore", "pipe", "pipe"] })
    let output = ""
    const keep = (d) => { output = (output + d).slice(-20_000) }
    child.stdout.on("data", keep)
    child.stderr.on("data", keep)
    child.on("close", (code, signal) => {
      const tests = existsSync(report) ? readFileSync(report, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []
      const counted = existsSync(count) ? JSON.parse(readFileSync(count, "utf8")) : undefined
      done({ file, part, parts, code: code ?? signal, tests, output, ms: Date.now() - started, ...counted })
    })
  })
}

/** What is wrong with a finished part, as text, or undefined. */
function problem(r) {
  const failed = r.tests.filter((t) => !t.ok && t.todo === undefined)
  if (failed.length) return failed.map((t) => `✗ ${t.name}\n${t.error}`).join("\n")
  if (r.names === undefined || r.code !== 0) return `The file stopped with ${r.code}.\n${r.output}`
  const top = r.tests.filter((t) => t.nesting === 0).length
  if (top !== r.mine) return `${r.mine} tests should have run and ${top} reported a result.\n${r.output}`
}

export async function runNodeTests({ cwd, files, split = {}, flaky = [], jobs = availableParallelism() * 2, idleMs = 10_000, stuckMs = 120_000, log = console.log }) {
  const scratch = mkdtempSync(join(tmpdir(), "remy-tests-")), started = Date.now()
  const size = (f) => statSync(join(cwd, f)).size
  const parts = files.toSorted((a, b) => (split[b] ?? 0) - (split[a] ?? 0) || size(b) - size(a))
    .flatMap((file) => Array.from({ length: split[file] ?? 1 }, (_, part) => ({ file, part, parts: split[file] ?? 1 })))
  const results = [], queue = [...parts]
  let n = 0, flakes = 0
  try {
    await Promise.all(Array.from({ length: Math.max(1, Math.min(jobs, parts.length)) }, async () => {
      for (let next; (next = queue.shift());) {
        const options = { cwd, flaky: flaky.filter((q) => !q.file || q.file === next.file), idleMs, stuckMs, scratch, ...next }
        const result = await runPart({ ...options, n: n++ })
        results.push(result)
        const wrong = problem(result)
        if (!wrong) continue
        // A second run only tells whoever reads this what kind of failure it is. The check still fails.
        const again = flakes++ < 3 ? problem(await runPart({ ...options, n: n++ })) : wrong
        result.wrong = true
        log(`\n${next.file}\n${wrong.split("\n").map((l) => "  " + l).join("\n")}\n  ${again ? "" : "It passed when run again, so it is flaky. Fix it, or quarantine it in scripts/ci/quarantine.json if it isn't yours."}`)
      }
    }))
    // Every part of a shared file must see the same tests in the same order, and together run each one once.
    for (const file of files) {
      const own = results.filter((r) => r.file === file)
      if (own.some((r) => r.wrong)) continue
      const names = JSON.stringify(own[0].names), ran = own.reduce((sum, r) => sum + r.mine, 0)
      const fault = !own[0].names.length ? "It has no tests." : own.some((r) => JSON.stringify(r.names) !== names) ? "Its tests aren't the same, in the same order, each time it loads, so it can't be split."
        : own.length > 1 && new Set(own[0].names).size < own[0].names.length ? "Two of its tests have the same name, so it can't be split."
        : flaky.some((q) => q.file === file && own[0].names.filter((name) => name === q.test).length > 1) ? "Two of its tests have the quarantined name."
        : ran !== own[0].names.length ? `It has ${own[0].names.length} tests but its parts ran ${ran}.` : undefined
      if (fault) { own[0].wrong = true; log(`\n${file}\n  ${fault}`) }
    }
  } finally { rmSync(scratch, { recursive: true, force: true }) }
  const all = results.flatMap((r) => r.tests)
  for (const t of all.filter((t) => t.todo !== undefined && !t.ok)) log(`::warning::Quarantined test failed: ${t.name} (${t.todo})`)
  const time = new Map()
  for (const r of results) time.set(r.file, (time.get(r.file) ?? 0) + r.ms)
  const slow = [...time].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([f, ms]) => `${f} ${(ms / 1000).toFixed(0)} s`)
  const wrong = new Set(results.filter((r) => r.wrong).map((r) => r.file))
  log(`\n${all.filter((t) => t.ok).length} tests passed in ${files.length} files in ${((Date.now() - started) / 1000).toFixed(0)} s, ${wrong.size ? `and ${wrong.size} files failed: ${[...wrong].join(", ")}` : "none failed"}. Slowest: ${slow.join(", ")}`)
  if (!files.length) log("No test files were found.")
  return { ok: files.length > 0 && wrong.size === 0, tests: all, results }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [id, ...named] = process.argv.slice(2)
  const step = checks[id]?.steps.flat().find((s) => s.nodeTests)
  if (!step) throw new Error(`${id} has no node:test files`)
  const cwd = resolve(here, "../..", checks[id].cwd)
  const [folder, ending] = step.nodeTests.split("*")
  const files = named.length ? named : readdirSync(join(cwd, folder)).filter((f) => f.endsWith(ending)).map((f) => folder + f).sort()
  const { ok } = await runNodeTests({ cwd, files, split: step.split, flaky: quarantined(id) })
  process.exitCode = ok ? 0 : 1
}
