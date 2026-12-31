// Works out which checks a change needs and runs them, on a developer's machine and on GitHub alike. See README.md.
import { spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { appendFileSync, copyFileSync, createWriteStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { availableParallelism, homedir, tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { checks } from "./checks.mjs"
import { quarantined } from "./quarantine.mjs"

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
/** A change to any of these can change what every check does. */
const COMMON = ["scripts/check", "scripts/ci/check.mjs", "scripts/ci/node-tests.mjs", "scripts/ci/node-tests-hook.mjs", "scripts/ci/node-tests-reporter.mjs",
  "scripts/ci/quarantine.mjs", "scripts/ci/quarantine.json", ".github/workflows/ci.yml"]

function git(args, options = {}) {
  const done = spawnSync("git", args, { cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 28, ...options })
  if (done.status !== 0) throw new Error(`git ${args[0]} failed: ${done.stderr.trim()}`)
  return done.stdout
}
const sha256 = (text) => createHash("sha256").update(text).digest("hex")

/** The tree of everything in the working copy that Git doesn't ignore, committed or not. */
export function workingTree() {
  const dir = mkdtempSync(join(tmpdir(), "remy-check-"))
  try {
    const index = join(dir, "index")
    copyFileSync(resolve(ROOT, git(["rev-parse", "--git-path", "index"]).trim()), index)
    const env = { ...process.env, GIT_INDEX_FILE: index }
    git(["add", "-A"], { env })
    return git(["write-tree", "--missing-ok"], { env }).trim()
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

/** Every file in a tree as [path, "mode type sha"]. */
export function filesOf(tree) {
  return git(["ls-tree", "-r", "-z", tree]).split("\0").filter(Boolean).map((line) => {
    const tab = line.indexOf("\t")
    return [line.slice(tab + 1), line.slice(0, tab)]
  })
}
const withoutEnding = (path) => path.replace(/\.[^./]*$/, "")
/** A file input also covers its name with another ending, because an import that leaves the ending out can pick that one instead. */
const covers = (input, path) => input === "" || (input.endsWith("/") ? path.startsWith(input) : path === input || withoutEnding(path) === withoutEnding(input))
/** The folder a check runs in and every folder above it, the repository's root first. */
const foldersOf = (cwd = "") => ["", ...cwd.split("/").filter(Boolean).map((_, i, parts) => parts.slice(0, i + 1).join("/") + "/")]
/**
 * Besides its inputs, a check reads whatever sits directly in its folder or one above it: package managers, make, Git and
 * others look there for a workspace, .npmrc or GNUmakefile that changes what the same command does. A .gitattributes above
 * an input changes how that input is checked out.
 */
export function reads(check, path) {
  if (COMMON.includes(path)) return true
  if (!path.endsWith(".md") && [check, ...(check.uses ?? []).map((other) => checks[other])].some(({ cwd }) => foldersOf(cwd).includes(path.slice(0, path.lastIndexOf("/") + 1)))) return true
  if (path.endsWith("/.gitattributes") && check.inputs.some((i) => i.startsWith(path.slice(0, -".gitattributes".length)))) return true
  return check.inputs.some((i) => !i.startsWith("!") && covers(i, path)) && !check.inputs.some((i) => i.startsWith("!") && covers(i.slice(1), path))
}
/** What a check is, with the checks whose packages it uses. */
const definition = (check) => JSON.stringify([check, ...(check.uses ?? []).map((other) => checks[other])])
/** One hash of a check's definition and everything it reads: the same hash means the same result. */
export const inputHash = (check, files) => sha256([definition(check), ...files.filter(([path]) => reads(check, path)).map((f) => f.join("\0"))].join("\n")).slice(0, 20)

/** The checks a change needs. When the list of checks changed, the old one isn't known here, so all are, and stored results sort out the rest. */
export function affected(before, after) {
  const list = (files) => files.find(([path]) => path === "scripts/ci/checks.mjs")?.[1]
  if (list(before) !== list(after)) return Object.keys(checks)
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

const PACKAGES = ["package.json", "package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", ".npmrc"]
const installs = new Map()
/** Installs one folder's packages, once however many checks share it, and only when the package files, their settings or Node changed. */
function install(check, io) {
  const cwd = join(ROOT, check.cwd)
  if (!installs.has(cwd)) installs.set(cwd, (async () => {
    const stamp = join(cwd, "node_modules/.remy-install")
    const settings = foldersOf(check.cwd).flatMap((folder) => PACKAGES.map((f) => folder + f)).filter((f) => existsSync(join(ROOT, f)))
    const want = sha256([process.version, check.install.run, ...settings.map((f) => f + "\0" + readFileSync(join(ROOT, f), "utf8"))].join("\0"))
    if (!process.argv.includes("--force") && existsSync(stamp) && readFileSync(stamp, "utf8") === want) return 0
    const code = await shell(check.install.run, { ...io, cwd })
    if (code === 0) writeFileSync(stamp, want)
    return code
  })())
  return installs.get(cwd)
}

/**
 * Runs a check's steps: each step's commands run side by side, and the next step starts when they all pass.
 * Returns undefined, or the command that failed.
 */
async function runSteps(id, { base, out }) {
  const check = checks[id]
  const cwd = join(ROOT, check.cwd ?? "")
  const io = { cwd, out, env: { CHECK_BASE: base ?? "", CI: process.env.CI ?? "" } }
  for (const needed of [check, ...(check.uses ?? []).map((other) => checks[other])]) {
    if (needed.install && await install(needed, io)) return `${needed.install.run} in ${needed.cwd}`
  }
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
  if (typeof check.node === "string" && process.versions.node !== check.node) return `Node ${check.node}`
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

/** Checks whose result is never kept: one that depends on the base or today's quarantine, and the quick ones over the whole repository. */
const once = (id) => Boolean(checks[id].base || checks[id].inPlan || quarantined(id).length)

async function local(args) {
  const flag = (name) => args.includes(name)
  const named = args.filter((a, i) => !a.startsWith("-") && args[i - 1] !== "--base")
  for (const id of named) if (!checks[id]) throw new Error(`There is no check called ${id}. There are: ${Object.keys(checks).join(", ")}`)
  const against = args.includes("--base") ? args[args.indexOf("--base") + 1] : "origin/main"
  const base = git(["merge-base", "HEAD", against]).trim()
  const files = filesOf(workingTree())
  const wanted = named.length ? named : flag("--all") ? Object.keys(checks) : affected(filesOf(base), files)
  const state = join(resolve(ROOT, git(["rev-parse", "--git-common-dir"]).trim()), "remy-checks")
  mkdirSync(join(state, "logs"), { recursive: true })
  const passed = (id) => join(state, `${id}-${inputHash(checks[id], files)}-${process.platform}-${process.version}`)

  const todo = [], elsewhere = []
  for (const id of wanted) {
    const why = missing(checks[id])
    if (why) { elsewhere.push(id); console.log(`–  ${id}: not run here, it needs ${why}. CI runs it.`) }
    else if (!flag("--force") && !once(id) && existsSync(passed(id))) console.log(`✓  ${id}: already passed with these files`)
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
    rmSync(passed(id), { force: true })
    const keep = !once(id)
    const log = join(state, "logs", id + ".log"), out = createWriteStream(log), at = Date.now()
    try {
      const bad = await runSteps(id, { base, out })
      await new Promise((r) => out.end(r))
      if (bad) {
        failures.push(id)
        console.log(`✗  ${id}: failed in ${seconds(at)}: ${bad}\n${readFileSync(log, "utf8").trimEnd().split("\n").slice(-40).map((l) => "   | " + l).join("\n")}\n   Full output: ${log}`)
      } else {
        console.log(`✓  ${id}: passed in ${seconds(at)}`)
        if (keep && inputHash(check, filesOf(workingTree())) === inputHash(check, files)) writeFileSync(passed(id), "")
        else if (keep) console.log(`   ${id}: its files changed while it ran, so this result isn't kept`)
      }
    } finally { unlock?.(); give(cores); done() }
  }))
  if (todo.length) console.log(failures.length ? `\n${failures.length} of ${todo.length} failed: ${failures.join(", ")} (${seconds(started)})` : `\nAll ${todo.length} passed in ${seconds(started)}`)
  if (elsewhere.length) console.log(`Still to check on CI: ${elsewhere.join(", ")}`)
  return failures.length ? 1 : 0
}

// ---- on GitHub ----

const recordName = (id, hash) => `passed-${id}-${hash}`

/**
 * Whether a run is proof that a check passed on the files behind `record`. An artifact's name isn't: any job in the
 * repository can upload one, and so can a package that a job installs. A job's name, its result and its steps' names come
 * from GitHub and the workflow. Runs of forks and bots, whose code nobody here has read yet, never count. A run on main does,
 * whoever pressed merge, and so does a rerun, whoever asked for it: neither changes whose code it is.
 */
export function proves(run, jobs, id, record) {
  if (run.path !== ".github/workflows/ci.yml" || !run.repository?.id || run.head_repository?.id !== run.repository.id) return false
  const landed = run.head_branch === "main" && run.event !== "pull_request"
  if (!landed && (run.actor?.type !== "User" || run.head_branch?.startsWith("dependabot/"))) return false
  return jobs.some((job) => job.name === id && job.conclusion === "success" && job.steps?.some((step) => step.name === `Record ${record}` && step.conclusion === "success"))
}

const asked = new Map()
/** GitHub's answer about this repository, asked once however many checks need it. */
function github(path) {
  const { GITHUB_API_URL, GITHUB_REPOSITORY, GITHUB_TOKEN } = process.env
  if (!asked.has(path)) asked.set(path, fetch(`${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/actions/${path}`,
    { headers: { authorization: `Bearer ${GITHUB_TOKEN}` }, signal: AbortSignal.timeout(5000) }).then((response) => {
    if (!response.ok) throw new Error(`GitHub answered ${response.status}`)
    return response.json()
  }))
  return asked.get(path)
}

/** The run that already passed this check on exactly these files, if GitHub can tell us. */
async function provenBy(id, hash) {
  const record = recordName(id, hash)
  try {
    const { artifacts } = await github(`artifacts?name=${record}&per_page=10`)
    for (const artifact of artifacts.filter((a) => !a.expired && a.workflow_run).slice(0, 3)) {
      const run = artifact.workflow_run.id
      const [details, { jobs }] = await Promise.all([github(`runs/${run}`), github(`runs/${run}/jobs?per_page=100`)])
      if (proves(details, jobs, id, record)) return run
    }
  } catch (error) {
    console.log(`Could not look up earlier results for ${id}, so it runs: ${error.message}`)
  }
}

const RUNNERS = { linux: "ubuntu-24.04", macos: "macos-26" }

/** Why this event leaves a check that its files would call for to a later run, or undefined. */
export function later(check, { event, draft, branch = "" }) {
  if (event !== "pull_request" || branch.startsWith("land/")) return
  if (draft && check.os === "macos") return "waits until this is ready for review, because GitHub has few Macs to give"
  if (check.afterMerge) return `runs on main and in batches: ${check.afterMerge}`
}

async function ciPlan({ event, full, draft, branch }) {
  const files = filesOf("HEAD")
  // GitHub checks out a merge of the pull request into its base, so the first parent is that base.
  const compared = event === "pull_request"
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
      const run = full || once(id) ? undefined : await provenBy(id, hash)
      if (run) verdict = `already passed on these files in [run ${run}](${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${run})`
      else {
        verdict = "**runs**"
        if (check.inPlan) here.push(id)
        else include.push({ id, runner: RUNNERS[check.os ?? "linux"], node: check.node ?? "", python: check.python ?? false, cache: check.buildCache ? join(check.cwd, ".build") : "",
          history: check.base ? 0 : 1, base: check.base ? base : "", record: once(id) ? "" : recordName(id, hash) })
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
 * The time a file with this content gets before a Swift build, in whole seconds. Swift recompiles a file whose time isn't
 * exactly what it was at the last build, and a checkout stamps every file with the current time, so a restored build would
 * compile everything again. A time taken from the content is the same on every runner and changes when the content does. It is
 * the content on disk, because .gitattributes can check one Git blob out as different bytes.
 */
export const contentTime = (bytes) => 1_000_000_000 + parseInt(sha256(bytes).slice(0, 7), 16)

function stampTimes(check) {
  const files = filesOf("HEAD").filter(([path]) => reads(check, path))
  for (const file of files.map(([path]) => join(ROOT, path)).filter((file) => lstatSync(file).isFile())) {
    const time = contentTime(readFileSync(file))
    utimesSync(file, time, time)
  }
  console.log(`[check] ${existsSync(join(ROOT, check.cwd, ".build")) ? "continuing the last build on main" : "no earlier build to continue from"}`)
}

async function ciRun(id) {
  const check = checks[id]
  if (check.buildCache) stampTimes(check)
  const failed = await runSteps(id, { base: process.env.CHECK_BASE, out: process.stdout })
  if (failed) { console.log(`::error title=${id}::${failed} failed. Run it yourself with: scripts/check ${id}`); return 1 }
  return 0
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const work = args[0] === "--ci-plan" ? ciPlan({ event: process.env.GITHUB_EVENT_NAME, full: process.env.CHECK_FULL === "true", draft: process.env.CHECK_DRAFT === "true", branch: process.env.GITHUB_HEAD_REF }) : args[0] === "--ci-run" ? ciRun(args[1]) : local(args)
  work.then((code) => { process.exitCode = code }, (error) => { console.error(error.message); process.exitCode = 2 })
}
