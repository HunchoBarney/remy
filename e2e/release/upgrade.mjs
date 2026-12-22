/**
 * Carries one person's Remy through an update and back, on the same saved data, and says what was lost at each step.
 *   node e2e/release/upgrade.mjs --live <checkout of the live Brain> --app <checkout of the installed app> [--keys <checkout>]
 * The new Brain and app are this checkout's.
 */
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const value = (name, or) => { const at = process.argv.indexOf("--" + name); return at < 0 ? or : resolve(process.argv[at + 1]) }
const next = resolve(import.meta.dirname, "../..")
const live = value("live"), app = value("app"), keys = value("keys", live)
const dir = mkdtempSync(join(tmpdir(), "remy-upgrade-"))
const steps = [
  ["today", live, app, "use"],
  ["new Brain, old app", next, app, "use"],
  ["new Brain, new app", next, next, "use"],
  ["old Brain again, new app", live, next, "use"],
  ["old Brain again, old app", live, app, "use"],
  ["updated a second time", next, next, "use"],
]
let failed = 0
for (const [name, brain, home, ...does] of steps) {
  const done = spawnSync(process.execPath, [join(import.meta.dirname, "step.mjs"), dir, name, ...does], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 600_000,
    env: { ...process.env, REMY_RIG_LIVE: "1", REMY_RIG_BRAIN: brain, REMY_RIG_KEYS: keys, REMY_RIG_HOME: home, REMY_RIG_NO_BUILD: "", REMY_RIG_CACHE_LOCAL: join(dir, "cache") } })
  process.stdout.write(done.stdout)
  if (done.status !== 0) { failed++; if (!done.stdout) process.stdout.write("✖ " + name + "\n" + done.stderr.slice(-3000)) }
}
const read = (name) => JSON.parse(readFileSync(join(dir, "result-" + name + ".json"), "utf8")).tables
try {
  const before = read("today"), after = read("new-Brain-new-app")
  for (const key of Object.keys(after)) if (!before[key]) console.log("new table " + key + " (" + after[key].columns + ")")
    else if (before[key].columns !== after[key].columns) console.log("changed table " + key + ": " + before[key].columns + " -> " + after[key].columns)
  for (const key of Object.keys(before)) if (!after[key]) console.log("missing table " + key)
} catch (error) { console.log(String(error)) }
console.log("State: " + dir)
process.exit(failed ? 1 : 0)
