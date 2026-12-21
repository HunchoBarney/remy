// Works out which checks a change needs and runs them, on a developer's machine and on GitHub alike. See README.md.
import { spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { appendFileSync, copyFileSync, createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { availableParallelism, homedir, tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { checks } from "./checks.mjs"
import { quarantined } from "./quarantine.mjs"

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
/** A change to any of these can change what every check does. */
const COMMON = ["scripts/ci/check.mjs", "scripts/ci/checks.mjs", "scripts/ci/node-tests.mjs", "scripts/ci/node-tests-hook.mjs", "scripts/ci/node-tests-reporter.mjs",
  "scripts/ci/quarantine.mjs", "scripts/ci/quarantine.json", ".github/workflows/ci.yml"]

function git(args, options = {}) {
  const done = spawnSync("git", args, { cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 28, ...options })
  if (done.status !== 0) throw new Error(`git ${args[0]} failed: ${done.stderr.trim()}`)
  return done.stdout
}
const sha256 = (text) => createHash("sha256").update(text).digest("hex")

/** The tree of everything in the working copy that Git doesn't ignore, committed or not. */
function workingTree() {
  const dir = mkdtempSync(join(tmpdir(), "remy-check-"))
  try {
    const index = join(dir, "index")
    copyFileSync(resolve(ROOT, git(["rev-parse", "--git-path", "index"]).trim()), index)
    const env = { ...process.env, GIT_INDEX_FILE: index }
    git(["add", "-A"], { env })
    return git(["write-tree"], { env }).trim()
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

/** Every file in a tree as [path, "mode type sha"]. */
export function filesOf(tree) {
  return git(["ls-tree", "-r", "-z", tree]).split("\0").filter(Boolean).map((line) => {
    const tab = line.indexOf("\t")
    return [line.slice(tab + 1), line.slice(0, tab)]
  })
}
const covers = (input, path) => input === "" || (input.endsWith("/") ? path.startsWith(input) : path === input)
export function reads(check, path) {
  if (COMMON.includes(path)) return true
  return check.inputs.some((i) => !i.startsWith("!") && covers(i, path)) && !check.inputs.some((i) => i.startsWith("!") && covers(i.slice(1), path))
}
/** One hash of everything a check reads: the same hash means the same result. */
export const inputHash = (check, files) => sha256(files.filter(([path]) => reads(check, path)).map((f) => f.join("\0")).join("\n")).slice(0, 20)

export function affected(before, after) {
  return Object.keys(checks).filter((id) => inputHash(checks[id], before) !== inputHash(checks[id], after))
}

// ---- running one check ----

function commandOf(id, step) {
  if (typeof step === "string") return step
  if (step.nodeTests) return `node "${join(ROOT, "scripts/ci/node-tests.mjs")}" ${id}`
  const flaky = quarantined(id).map((q) => q.test)
  const swift = `swift test ${step.swiftTests}`
  if (!flaky.length) return swift
  // A quarantined test still runs, after the rest and without failing the check.
  return `${swift} ${flaky.map((t) => `--skip '${t}'`).join(" ")} && { swift test --skip-build ${step.swiftTests} ${flaky.map((t) => `--filter '${t}'`).join(" ")} || echo "::warning::A quarantined Swift test failed"; }`
}

const running = new Set()
function shell(command, { cwd, env, out }) {
  return new Promise((done) => {
    const child = spawn("bash", ["-eo", "pipefail", "-c", command], { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"], detached: true })
    running.add(child)
    child.stdout.on("data", (d) => out.write(d))
    child.stderr.on("data", (d) => out.write(d))
    child.on("close", (code, signal) => { running.delete(child); done(code ?? `stopped by ${signal}`) })
  })
}
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => {
  for (const child of running) try { process.kill(-child.pid, "SIGKILL") } catch {}
  process.exit(130)
})

/** Runs the install only when its lockfile, or Node, changed since the last one that worked. */
async function install(check, cwd, io) {
  if (!check.install) return 0
  const stamp = join(cwd, "node_modules/.remy-install")
  const want = sha256([process.version, check.install.run, ...check.install.lock.map((f) => readFileSync(join(cwd, f), "utf8"))].join("\0"))
  if (existsSync(stamp) && readFileSync(stamp, "utf8") === want) return 0
  const code = await shell(check.install.run, io)
  if (code === 0) writeFileSync(stamp, want)
  return code
}

/**
 * Runs a check's steps: each step's commands run side by side, and the next step starts when they all pass.
 * Returns undefined, or the command that failed.
 */
async function runSteps(id, { base, out }) {
  const check = checks[id]
  const cwd = join(ROOT, check.cwd ?? "")
  const io = { cwd, out, env: { CHECK_BASE: base ?? "", CI: process.env.CI ?? "" } }
  if (await install(check, cwd, io)) return check.install.run
  for (const step of check.steps) {
    const commands = step.map((s) => commandOf(id, s))
    const codes = await Promise.all(commands.map(async (command) => {
      const started = Date.now()
      const code = await shell(command, io)
      out.write(`\n[check] ${code === 0 ? "passed" : "FAILED"} in ${seconds(started)}: ${command}\n`)
      return code
    }))
    const failed = codes.findIndex((code) => code !== 0)
    if (failed >= 0) return commands[failed]
  }
}
const seconds = (since) => ((Date.now() - since) / 1000).toFixed(0) + " s"

// ---- on a developer's machine ----

function missing(check) {
  if (check.os === "macos" && process.platform !== "darwin") return check.needs.why
  if (check.needs && spawnSync("bash", ["-c", `command -v ${check.needs.command}`]).status !== 0) return check.needs.why
}

/** Only one of these runs at a time on this machine, whichever checkout asks. */
async function machineLock(id, note) {
  const dir = join(homedir(), ".cache/remy-check", id + ".lock")
  mkdirSync(dirname(dir), { recursive: true })
  for (let told = false; ; ) {
    try {
      mkdirSync(dir)
      writeFileSync(join(dir, "pid"), String(process.pid))
      return () => rmSync(dir, { recursive: true, force: true })
    } catch (error) {
      if (error.code !== "EEXIST") throw error
      const pid = existsSync(join(dir, "pid")) ? Number(readFileSync(join(dir, "pid"), "utf8")) : 0
      let alive = Date.now() - (statSync(dir, { throwIfNoEntry: false })?.mtimeMs ?? 0) < 2000
      if (pid) try { process.kill(pid, 0); alive = true } catch (e) { alive = e.code === "EPERM" }
      if (!alive) { rmSync(dir, { recursive: true, force: true }); continue }
      if (!told) note(`waiting for another ${id} check on this machine`)
      told = true
      await new Promise((r) => setTimeout(r, 1000))
    }
  }
}

async function local(args) {
  const flag = (name) => args.includes(name)
  const named = args.filter((a, i) => !a.startsWith("-") && args[i - 1] !== "--base")
  for (const id of named) if (!checks[id]) throw new Error(`There is no check called ${id}. There are: ${Object.keys(checks).join(", ")}`)
  const against = args.includes("--base") ? args[args.indexOf("--base") + 1] : "origin/main"
  const base = git(["merge-base", "HEAD", against]).trim()
  const files = filesOf(workingTree())
  const wanted = named.length ? named : flag("--all") ? Object.keys(checks) : affected(filesOf(base), files)
  if (flag("--inputs")) { for (const id of wanted) console.log(`${id} ${macRecord(inputHash(checks[id], files))}`); return 0 }
  const state = join(resolve(ROOT, git(["rev-parse", "--git-common-dir"]).trim()), "remy-checks")
  mkdirSync(join(state, "logs"), { recursive: true })
  const passed = (id) => join(state, `${id}-${inputHash(checks[id], files)}-${process.platform}-${process.version}`)

  const todo = [], elsewhere = []
  for (const id of wanted) {
    const why = missing(checks[id])
    if (why) { elsewhere.push(id); console.log(`–  ${id}: not run here, it needs ${why}. CI runs it.`) }
    else if (!flag("--force") && !checks[id].base && existsSync(passed(id))) console.log(`✓  ${id}: already passed with these files`)
    else todo.push(id)
  }
  if (!wanted.length) console.log(`Nothing changed since ${against} that any check reads.`)
  if (flag("--plan")) { for (const id of todo) console.log(`→  ${id}: would run`); return 0 }

  const total = availableParallelism(), started = Date.now(), failures = [], folders = new Map()
  let free = total, wake = []
  const take = async (n) => { while (free < n) await new Promise((r) => wake.push(r)); free -= n }
  const give = (n) => { free += n; for (const r of wake.splice(0)) r() }
  // Largest first, and two checks that build in one folder take turns.
  todo.sort((a, b) => checks[b].cores - checks[a].cores)
  await Promise.all(todo.map(async (id) => {
    const check = checks[id], cores = Math.min(check.cores, total), folder = check.cwd ?? id
    const before = folders.get(folder)
    let done
    folders.set(folder, new Promise((r) => { done = r }))
    await before
    await take(cores)
    const unlock = check.exclusive ? await machineLock(id, (m) => console.log(`…  ${id}: ${m}`)) : undefined
    const log = join(state, "logs", id + ".log"), out = createWriteStream(log), at = Date.now()
    try {
      const bad = await runSteps(id, { base, out })
      await new Promise((r) => out.end(r))
      if (bad) {
        failures.push(id)
        console.log(`✗  ${id}: failed in ${seconds(at)}: ${bad}\n${readFileSync(log, "utf8").trimEnd().split("\n").slice(-40).map((l) => "   | " + l).join("\n")}\n   Full output: ${log}`)
      } else {
        console.log(`✓  ${id}: passed in ${seconds(at)}`)
        if (inputHash(check, filesOf(workingTree())) === inputHash(check, files)) writeFileSync(passed(id), "")
        else console.log(`   ${id}: its files changed while it ran, so this result isn't kept`)
      }
    } finally { unlock?.(); give(cores); done() }
  }))
  if (todo.length) console.log(failures.length ? `\n${failures.length} of ${todo.length} failed: ${failures.join(", ")} (${seconds(started)})` : `\nAll ${todo.length} passed in ${seconds(started)}`)
  if (elsewhere.length) console.log(`Still to check on CI: ${elsewhere.join(", ")}`)
  return failures.length ? 1 : 0
}

// ---- on GitHub ----

const recordName = (id, hash) => `passed-${id}-${hash}`

/** The run in this repository that already passed this check on exactly these files, if GitHub can tell us. */
async function provenBy(id, hash) {
  try {
    const { GITHUB_API_URL, GITHUB_REPOSITORY, GITHUB_TOKEN } = process.env
    const response = await fetch(`${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/actions/artifacts?name=${recordName(id, hash)}&per_page=10`,
      { headers: { authorization: `Bearer ${GITHUB_TOKEN}` }, signal: AbortSignal.timeout(5000) })
    if (!response.ok) throw new Error(`GitHub answered ${response.status}`)
    const { artifacts } = await response.json()
    return artifacts.find((a) => !a.expired && a.workflow_run && a.workflow_run.head_repository_id === a.workflow_run.repository_id)?.workflow_run.id
  } catch (error) {
    console.log(`Could not look up earlier results for ${id}, so it runs: ${error.message}`)
  }
}

/** What a Mac outside GitHub writes on a pull request's head commit after its check passed: the check, and a hash of the files it passed on. */
export const macContext = (id) => `mac/${id}`
export const macRecord = (hash) => `inputs ${hash}`

/**
 * The status saying this Mac check passed on exactly these files, if someone who can push here wrote one on this head.
 * Only the newest status counts, so a later failure takes back an earlier pass.
 */
export function macProof(statuses, id, hash) {
  const newest = statuses.filter((s) => s.context === macContext(id)).sort((a, b) => b.id - a.id)[0]
  return newest?.state === "success" && newest.description?.split(",")[0] === macRecord(hash) ? newest : undefined
}
async function provenOnMac(id, hash, head) {
  if (!head) return
  try {
    const { GITHUB_API_URL, GITHUB_REPOSITORY, GITHUB_TOKEN } = process.env
    const response = await fetch(`${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/commits/${head}/statuses?per_page=100`,
      { headers: { authorization: `Bearer ${GITHUB_TOKEN}` }, signal: AbortSignal.timeout(5000) })
    if (!response.ok) throw new Error(`GitHub answered ${response.status}`)
    return macProof(await response.json(), id, hash)
  } catch (error) {
    console.log(`Could not look up a Mac's result for ${id}, so it runs: ${error.message}`)
  }
}

const RUNNERS = { linux: "ubuntu-24.04", macos: "macos-26" }

/** Why this event leaves a check that its files would call for to a later run, or undefined. */
export function later(check, { event, draft, branch = "" }) {
  if (event !== "pull_request" || branch.startsWith("land/")) return
  if (draft && check.os === "macos") return "waits until this is ready for review, because GitHub has few Macs to give"
  if (check.afterMerge) return `runs on main and in batches: ${check.afterMerge}`
}

async function ciPlan({ event, full, draft, branch, head }) {
  const files = filesOf("HEAD")
  // GitHub checks out a merge of the pull request into its base, so the first parent is that base.
  const compared = event === "pull_request" || event === "merge_group"
  const base = compared ? git(["rev-parse", "HEAD^1"]).trim() : undefined
  const touched = compared ? affected(filesOf(base), files) : Object.keys(checks)
  const include = [], here = [], rows = []
  await Promise.all(Object.entries(checks).map(async ([id, check]) => {
    const hash = inputHash(check, files)
    let verdict
    if (check.base && !compared) verdict = "skipped: it only compares a pull request with its base"
    else if (!touched.includes(id)) verdict = "not affected"
    else if (later(check, { event, draft, branch })) verdict = later(check, { event, draft, branch })
    else {
      const run = full || check.base ? undefined : await provenBy(id, hash)
      const mac = !run && !full && check.os === "macos" && event === "pull_request" ? await provenOnMac(id, hash, head) : undefined
      if (mac) verdict = `already passed on these files on a Mac, recorded by ${mac.creator?.login} (${mac.description})`
      else if (run) verdict = `already passed on these files in [run ${run}](${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${run})`
      else {
        verdict = "**runs**"
        if (check.inPlan) here.push(id)
        else include.push({ id, runner: RUNNERS[check.os ?? "linux"], node: check.node ?? "", python: check.python ?? false, cache: check.buildCache ? join(check.cwd, ".build") : "",
          history: check.base ? 0 : 1, base: check.base ? base : "", record: check.base ? "" : recordName(id, hash) })
      }
    }
    rows.push(`| ${id} | ${verdict} |`)
  }))
  const summary = ["| Check | This run |", "| --- | --- |", ...rows.sort()].join("\n")
  console.log(summary)
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary + "\n")
  appendFileSync(process.env.GITHUB_OUTPUT, `include=${JSON.stringify(include)}\nany=${include.length > 0}\n`)
  // Too quick to be worth a runner of its own, of which GitHub gives this repository 20 at once.
  let failed = 0
  for (const id of here) failed ||= await ciRun(id)
  return failed
}

/**
 * A checkout stamps every file with the current time, so a restored Swift build would compile everything again.
 * This gives each file that is unchanged since that build the time it had then.
 */
function buildTimes(check, save) {
  const list = join(ROOT, check.cwd, ".build/remy-times.json")
  const files = filesOf("HEAD").filter(([path]) => reads(check, path))
  if (save) {
    if (existsSync(dirname(list))) writeFileSync(list, JSON.stringify(Object.fromEntries(files.map(([path, sha]) => [path, [sha, statSync(join(ROOT, path)).mtimeMs / 1000]]))))
    return
  }
  if (!existsSync(list)) return console.log("[check] no earlier build to continue from")
  const was = JSON.parse(readFileSync(list, "utf8"))
  let same = 0
  for (const [path, sha] of files) if (was[path]?.[0] === sha) { utimesSync(join(ROOT, path), was[path][1], was[path][1]); same++ }
  console.log(`[check] continuing an earlier build: ${same} of ${files.length} files are unchanged`)
}

async function ciRun(id) {
  const check = checks[id]
  if (check.buildCache) buildTimes(check, false)
  const failed = await runSteps(id, { base: process.env.CHECK_BASE, out: process.stdout })
  if (failed) { console.log(`::error title=${id}::${failed} failed. Run it yourself with: scripts/check ${id}`); return 1 }
  if (check.buildCache) buildTimes(check, true)
  return 0
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const work = args[0] === "--ci-plan" ? ciPlan({ event: process.env.GITHUB_EVENT_NAME, full: process.env.CHECK_FULL === "true", draft: process.env.CHECK_DRAFT === "true", branch: process.env.GITHUB_HEAD_REF, head: process.env.CHECK_HEAD }) : args[0] === "--ci-run" ? ciRun(args[1]) : local(args)
  work.then((code) => { process.exitCode = code }, (error) => { console.error(error.message); process.exitCode = 2 })
}
