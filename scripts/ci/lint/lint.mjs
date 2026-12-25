// Keeps the code from getting worse: a few linter rules and a limit on size, with today's problems written down in
// baseline.json, which can only shrink. scripts/ci/README.md explains it; `scripts/lint` runs it.
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { dirname, join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import { ROOT, workingTree } from "../check.mjs"

/** The most lines a file and a function may have. One in baseline.json may have what it says there instead. */
export const LIMITS = { files: 1000, functions: 150 }
/**
 * How far over its number a file or function may go, all pull requests together: a part of the number, and at least this
 * many lines. It is there for the work that was open when the limits came. Once that has landed, make every one 0.
 */
export const ROOM = { files: { part: 0.05, least: 25 }, functions: { part: 0.1, least: 40 } }
/** A file or function that got this much shorter has to be written down as such. Less isn't worth a conflict in baseline.json. */
const WORTH_NOTING = 20

export const AREAS = {
  brain: ["brain/src"],
  home: ["nodes/mac/Home/src"],
  mac: ["nodes/mac/Sources", "nodes/mac/RemyCode/Sources"],
  helper: ["nodes/mac/CodeServer/src", "runner/src"],
}
const HERE = dirname(fileURLToPath(import.meta.url))
const SETTINGS = "scripts/ci/lint/", BASELINE = SETTINGS + "baseline.json"
const SWIFTLINT = {
  version: "0.65.1",
  darwin: ["portable_swiftlint.zip", "swiftlint", "c1e429b0599cf1b516f369a2d9ec04eaf0e436f3c12b637df8851fa52ff694d0"],
  "linux-x64": ["swiftlint_linux_amd64.zip", "swiftlint-static", "caeed6f4a679c35539ffaf124f6c4ab4a8416917f7d8796279dc52b74026059d"],
  "linux-arm64": ["swiftlint_linux_arm64.zip", "swiftlint-static", "9ffa52f478e6d8eb485d37d14715ffac90abc81c58f3370d598bf75be05605f8"],
}

const areaOf = (path) => Object.keys(AREAS).find((area) => AREAS[area].some((folder) => path.startsWith(folder + "/")))
/** Code copied from others, kept as they wrote it. */
const COPIED = ["boardui", "react-bits", "reactbits"].map((name) => `nodes/mac/Home/src/vendor/${name}/`)
const ours = (path) => /\.([cm]?[jt]sx?|swift)$/.test(path) && !/\.test\.tsx?$|\.d\.ts$/.test(path) && !COPIED.some((folder) => path.startsWith(folder))
/** A comment that turns the linter off is counted as a problem itself, or anything could be hidden with one. */
const OFF = /\b(eslint|oxlint|swiftlint)[-:]\s*disable\b/
/**
 * The app's text has four sizes: 22 (`text-display`), 15 (`text-lead`), 13 (`text-body`) and 12 (`text-small`). This finds the
 * others, in classes, styles and CSS. Letters that belong to a picture, like initials, are sized with it in `cqw` or `em`.
 */
const SIZES = [22, 15, 13, 12]
const NAMED = "text-(?:xxs|xs|meta|base|lg|[2-9]?xl)(?![\\w-])"
const WRITTEN = [
  new RegExp(`(?<![\\w-])${NAMED}|var\\(--${NAMED}`, "g"),
  /(?<![\w-])text-\[(?:length:)?([\d.]+)(px|rem|pt)\]/g,
  /\bfont(?:-size|Size)?:\s*["'`]?[^;"'`}]*?(?<![\w.#-])([\d.]+)(px|rem|pt)/g,
  /\bfontSize:\s*([\d.]+)(?![\w.%])/g,
]
const otherSizes = (line) => WRITTEN.flatMap((written) => [...line.matchAll(written)]).filter(([, number, unit = "px"]) => !number || unit !== "px" || !SIZES.includes(Number(number)))
const sum = (numbers) => numbers.reduce((a, b) => a + b, 0)

/**
 * How long code is. Comments and blank lines are free, so nobody deletes an explanation to fit, and a line counts once for
 * every 120 characters, so nobody joins lines to fit either.
 */
export function sizeOf(text) {
  let size = 0, comment = false
  for (let line of text.split("\n")) {
    line = line.trim()
    if (comment || line.startsWith("/*")) {
      const end = line.indexOf("*/", comment ? 0 : 2)
      comment = end < 0
      line = comment ? "" : line.slice(end + 2).trim()
    }
    if (!line.startsWith("//")) size += Math.ceil(line.length / 120)
  }
  return size
}

function run(command, args, options = {}) {
  const done = spawnSync(command, args, { encoding: "utf8", maxBuffer: 1 << 28, ...options })
  if (done.error) throw done.error
  return done
}
function git(...args) {
  const done = run("git", args, { cwd: ROOT })
  if (done.status !== 0) throw new Error(`git ${args[0]} failed: ${done.stderr.trim()}`)
  return done.stdout.trim()
}

/** SwiftLint's own release for this machine, downloaded once and checked. */
function swiftlint() {
  const [zip, name, sha] = SWIFTLINT[process.platform === "darwin" ? "darwin" : `${process.platform}-${process.arch}`] ?? []
  if (!zip) throw new Error(`SwiftLint has no release for ${process.platform} ${process.arch}. CI checks the Mac app's code.`)
  const dir = join(homedir(), ".cache/remy-check/swiftlint-" + SWIFTLINT.version), program = join(dir, name)
  if (existsSync(program)) return program
  mkdirSync(dirname(dir), { recursive: true })
  const fresh = mkdtempSync(dir + "-"), file = join(fresh, zip)
  try {
    const url = `https://github.com/realm/SwiftLint/releases/download/${SWIFTLINT.version}/${zip}`
    if (run("curl", ["-fsSL", "--retry", "3", "-o", file, url]).status !== 0) throw new Error(`Could not download ${url}`)
    const got = createHash("sha256").update(readFileSync(file)).digest("hex")
    if (got !== sha) throw new Error(`${url} isn't the file that was pinned: its SHA-256 is ${got}`)
    if (run("unzip", ["-q", file, name, "-d", fresh]).status !== 0) throw new Error(`Could not unpack ${zip}`)
    rmSync(file)
    if (!existsSync(dir)) renameSync(fresh, dir)
    return program
  } finally { rmSync(fresh, { recursive: true, force: true }) }
}

/**
 * Measures some areas of a commit or tree: { files: { path: size }, functions: { "path name": size }, problems: { area: { rule: [{ file, line, text, message }] } } }.
 * It works on a copy without packages, so an installed node_modules can't change the answer.
 */
export function measure(tree, areas) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "remy-lint-")))
  try {
    const folders = Object.values(AREAS).flat().filter((folder) => git("ls-tree", "-d", tree, folder))
    git("archive", "-o", join(dir, "code.tar"), tree, ...folders)
    if (run("tar", ["-xf", "code.tar"], { cwd: dir }).status !== 0) throw new Error("Could not unpack the code to check")
    writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions: {
      target: "es2024", module: "esnext", moduleResolution: "bundler", lib: ["es2024", "dom", "dom.iterable"], types: [], strict: true, noEmit: true,
      skipLibCheck: true, jsx: "react-jsx", allowImportingTsExtensions: true, resolveJsonModule: true, paths: { "@/*": ["./nodes/mac/Home/src/*"] },
    } }))
    const all = git("ls-tree", "-r", "-z", "--name-only", tree, ...folders).split("\0").filter((path) => areas.includes(areaOf(path)))
    const paths = all.filter(ours), styles = all.filter((path) => path.endsWith(".css") && !COPIED.some((folder) => path.startsWith(folder)))
    return read(dir, areas, paths, styles)
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

function read(dir, areas, paths, styles) {
  const texts = new Map(paths.map((path) => [path, readFileSync(join(dir, path))]))
  const found = { files: Object.fromEntries(paths.map((path) => [path, sizeOf(texts.get(path).toString())])), functions: {}, problems: Object.fromEntries(areas.map((area) => [area, {}])) }
  const long = []
  const problem = (rule, file, line, message) => (found.problems[areaOf(file)][rule] ??= []).push({ file, line, message, text: texts.get(file).toString().split("\n")[line - 1]?.trim() ?? "" })

  for (const [file, text] of texts) if (OFF.test(text)) text.toString().split("\n").forEach((line, i) => { if (OFF.test(line)) problem("linter-off", file, i + 1, "This comment turns the linter off. Fix what it hides instead.") })

  for (const file of [...paths, ...styles]) if (areaOf(file) === "home") {
    texts.set(file, texts.get(file) ?? readFileSync(join(dir, file)))
    texts.get(file).toString().split("\n").forEach((line, i) => { for (const [size] of otherSizes(line)) problem("text-size", file, i + 1, `${size} isn't one of the app's four text sizes. Use text-display, text-lead, text-body or text-small.`) })
  }

  const typescript = paths.filter((path) => !path.endsWith(".swift"))
  if (typescript.length) {
    const args = ["-c", join(HERE, "oxlint.json"), "--disable-nested-config", "--no-ignore", "--type-aware", "-f", "json", ...areas.flatMap((area) => AREAS[area]).filter((folder) => existsSync(join(dir, folder)))]
    const done = run(join(HERE, "node_modules/.bin/oxlint"), args, { cwd: dir, env: { ...process.env, OXLINT_TSGOLINT_PATH: join(HERE, "node_modules/.bin/tsgolint") } })
    if (!done.stdout.startsWith("{")) throw new Error(`oxlint could not run: ${done.stdout}${done.stderr}`)
    for (const { code, filename: file, message, labels } of JSON.parse(done.stdout).diagnostics) {
      if (!texts.has(file)) continue
      const { line, offset, length } = labels[0]?.span ?? {}
      if (!code) throw new Error(`${file}:${line}: ${message}`)
      if (code === "eslint(max-lines-per-function)") long.push([file, message.match(/`(.+)`/)?.[1] ?? "(unnamed)", sizeOf(texts.get(file).subarray(offset, offset + length).toString())])
      else problem(code.replace(/^.*\((.+)\)$/, "$1"), file, line, message)
    }
  }
  const swift = paths.filter((path) => path.endsWith(".swift"))
  if (swift.length) {
    const done = run(swiftlint(), ["lint", "--no-cache", "--quiet", "--config", join(HERE, "swiftlint.yml"), "--reporter", "json", ...AREAS.mac.filter((folder) => existsSync(join(dir, folder)))], { cwd: dir })
    if (!done.stdout.trimStart().startsWith("[")) throw new Error(`SwiftLint could not run: ${done.stdout}${done.stderr}`)
    for (const { rule_id: rule, file: path, line, reason } of JSON.parse(done.stdout)) {
      const file = relative(dir, path)
      if (!texts.has(file)) continue
      if (rule === "function_body_length") long.push([file, texts.get(file).toString().split("\n")[line - 1].match(/\b(?:func\s+([^\s(<]+)|init|deinit|subscript)/)?.reverse().find(Boolean) ?? "(unnamed)", Number(reason.match(/spans (\d+)/)[1])])
      else problem(rule, file, line, reason)
    }
  }
  // Two functions with one name in a file are told apart by size, the longest first.
  for (const [file, name, size] of long.sort((a, b) => b[2] - a[2])) {
    let key = `${file} ${name}`
    for (let n = 2; key in found.functions; n++) key = `${file} ${name} #${n}`
    found.functions[key] = size
  }
  return found
}

const countsOf = (problems) => Object.fromEntries(Object.entries(problems).map(([rule, list]) => [rule, list.length]))
const ceiling = (kind, number) => number + Math.max(ROOM[kind].least, Math.floor(number * ROOM[kind].part))
/** How far everything in an area is over the limit, together. Splitting or renaming something long doesn't raise it. */
const excess = (kind, sizes, area) => sum(Object.entries(sizes).filter(([key]) => areaOf(key) === area).map(([, size]) => Math.max(0, size - LIMITS[kind])))

/** Whether an area is no further over the limit, all in all, than the baseline says or than it was before this change. */
const onlyMoved = (kind, key, now, allowed, was) => {
  const area = areaOf(key), is = excess(kind, now[kind], area)
  return is <= excess(kind, allowed[kind], area) || is <= excess(kind, was()[kind], area)
}

/** What got worse than the baseline allows: [{ kind, key, now, may, listed }] for sizes and [{ kind, area, rule, now, may }] for problems. `was` measures the code before the change. */
export function worse(now, allowed, was) {
  const out = []
  for (const kind of ["files", "functions"]) for (const [key, size] of Object.entries(now[kind])) {
    const listed = allowed[kind][key]
    if (size <= ceiling(kind, listed ?? LIMITS[kind])) continue
    if (listed === undefined && onlyMoved(kind, key, now, allowed, was)) continue
    out.push({ kind, key, now: size, may: ceiling(kind, listed ?? LIMITS[kind]), listed })
  }
  for (const [area, rules] of Object.entries(now.problems)) for (const [rule, list] of Object.entries(rules)) {
    const may = allowed.problems[area]?.[rule] ?? 0
    if (list.length > may) out.push({ kind: "problems", area, rule, now: list.length, may })
  }
  return out
}

/** The baseline with every improvement written down, and nothing raised. Something long that was split or renamed gets its own entry. */
export function tightened(now, allowed, was) {
  const next = structuredClone(allowed)
  const measured = Object.keys(now.problems)
  for (const kind of ["files", "functions"]) {
    for (const key of Object.keys(next[kind])) {
      if (!measured.includes(areaOf(key))) continue
      const size = now[kind][key] ?? 0
      if (size <= LIMITS[kind]) delete next[kind][key]
      else next[kind][key] = Math.min(next[kind][key], size)
    }
    for (const [key, size] of Object.entries(now[kind])) {
      if (allowed[kind][key] === undefined && size > ceiling(kind, LIMITS[kind]) && onlyMoved(kind, key, now, allowed, was)) next[kind][key] = size
    }
  }
  for (const area of measured) for (const rule of Object.keys(next.problems[area] ?? {})) {
    const count = now.problems[area][rule]?.length ?? 0
    if (count === 0) delete next.problems[area][rule]
    else next.problems[area][rule] = Math.min(next.problems[area][rule], count)
  }
  return next
}

/** What is better than baseline.json says by enough to write down. */
export function better(now, allowed, was) {
  const next = tightened(now, allowed, was), out = []
  for (const kind of ["files", "functions"]) for (const key of new Set([...Object.keys(allowed[kind]), ...Object.keys(next[kind])])) {
    const was = allowed[kind][key], is = next[kind][key]
    if (was === undefined) out.push({ kind, key, now: is })
    else if (was - (now[kind][key] ?? 0) >= WORTH_NOTING && was !== is) out.push({ kind, key, was, now: now[kind][key] ?? 0 })
  }
  for (const [area, rules] of Object.entries(allowed.problems)) for (const [rule, was] of Object.entries(rules)) {
    const is = next.problems[area][rule] ?? 0
    if (is < was) out.push({ kind: "problems", area, rule, was, now: is })
  }
  return out
}

/** Entries of `mine` that are higher than the base's baseline, or so low that the next change would be blamed for it. */
export function wrong(mine, allowed, now, was, batch) {
  const right = tightened(now, allowed, was), out = []
  const compare = (name, is, may, least = 0, room = is ?? 0) => { if ((is ?? 0) > (may ?? least)) out.push(`${name} went up`); else if (least > room && !batch) out.push(`${name} is lower than what is there`) }
  for (const kind of ["files", "functions"]) for (const key of new Set([...Object.keys(mine[kind]), ...Object.keys(right[kind])])) compare(key, mine[kind][key], allowed[kind][key], right[kind][key], ceiling(kind, mine[kind][key] ?? LIMITS[kind]))
  for (const area of Object.keys(AREAS)) for (const rule of new Set([mine, right].flatMap((from) => Object.keys(from.problems[area] ?? {})))) compare(`${area} ${rule}`, mine.problems[area]?.[rule], allowed.problems[area]?.[rule], right.problems[area]?.[rule])
  return out
}

const sorted = (object) => Object.fromEntries(Object.entries(object).sort(([a], [b]) => (a < b ? -1 : 1)))
const write = (baseline) => writeFileSync(join(ROOT, BASELINE), JSON.stringify({
  files: sorted(baseline.files), functions: sorted(baseline.functions), problems: Object.fromEntries(Object.keys(AREAS).map((area) => [area, sorted(baseline.problems[area] ?? {})])),
}, null, 2) + "\n")

const n = (number) => number.toLocaleString("en-US")
const named = (key) => { const at = key.indexOf(" "); return at < 0 ? key : `${key.slice(at + 1)} in ${key.slice(0, at)}` }

function main(args) {
  const github = process.env.GITHUB_ACTIONS === "true"
  const head = github ? "HEAD" : workingTree()
  // On GitHub, HEAD is the pull request merged into its base, so its first parent is that base.
  const base = github ? git("rev-parse", "HEAD^1") : process.env.CHECK_BASE || git("merge-base", "HEAD", "origin/main")
  const at = (tree, path) => git("ls-tree", "-r", tree, path)
  const settings = (tree) => at(tree, SETTINGS).split("\n").filter((line) => !/\/baseline\.json$|\.test\.mjs$/.test(line)).join("\n")
  const mine = existsSync(join(ROOT, BASELINE)) ? JSON.parse(readFileSync(join(ROOT, BASELINE), "utf8")) : undefined
  const started = at(base, BASELINE)
  const rules = !started || settings(head) !== settings(base)
  if (!mine && (github || !rules)) return fail([`${BASELINE} is missing. Take main's version.`])
  // A batch from scripts/land can't write down what its parts improved together, and undoing a change puts its old numbers back.
  const branch = process.env.GITHUB_HEAD_REF ?? "", batch = branch.startsWith("land/"), revert = branch.startsWith("revert-")
  const touched = Object.keys(AREAS).filter((area) => AREAS[area].some((folder) => at(head, folder) !== at(base, folder)))
  const update = args.includes("--update")
  if (rules && touched.length && started && !revert) return fail(["The linter's rules or limits changed together with the code they judge. Make them two pull requests."])

  const areas = rules || update || at(head, BASELINE) !== started ? Object.keys(AREAS) : touched
  if (!areas.length) { console.log("Nothing the linters read has changed."); return 0 }
  const now = measure(head, areas)
  if (!mine) {
    const over = (kind) => Object.fromEntries(Object.entries(now[kind]).filter(([, size]) => size > LIMITS[kind]))
    write({ files: over("files"), functions: over("functions"), problems: Object.fromEntries(Object.entries(now.problems).map(([area, found]) => [area, countsOf(found)])) })
    console.log(`Wrote ${BASELINE} for the first time.`)
    return 0
  }
  const allowed = rules || revert ? mine : JSON.parse(git("show", `${base}:${BASELINE}`))

  let before
  const was = () => (before ??= measure(base, areas))
  const problems = (measured, { area, rule }) => measured.problems[area][rule] ?? []
  const size = (measured, { kind, key }) => measured[kind][key] ?? 0
  const value = (measured, item) => (item.kind === "problems" ? problems(measured, item).length : size(measured, item))
  // Something main already has wrong isn't this change's fault, and what someone else improved isn't its job to write down.
  // New rules bring a baseline that covers what they find.
  const bad = worse(now, allowed, was).filter((item) => rules || value(now, item) > value(was(), item))

  if (update) write(tightened(now, allowed, was))
  const said = []
  for (const item of bad) {
    if (item.kind !== "problems") {
      const grew = `${named(item.key)} grew from ${n(size(was(), item))} to ${n(item.now)} lines, and may have ${n(item.may)}.`
      said.push([item.key.split(" ")[0], undefined, `${grew} ${item.kind === "files" ? "Put the new code in a file of its own, or move something out." : "Take a step out of it into a function of its own."}`])
      continue
    }
    const old = problems(was(), item).map(({ file, text }) => file + text)
    const added = problems(now, item).filter(({ file, text }) => { const i = old.indexOf(file + text); if (i >= 0) old.splice(i, 1); return i < 0 })
    for (const { file, line, message } of added.slice(0, 10)) said.push([file, line, `${item.rule}: ${message}`])
    said.push([undefined, undefined, `${item.area} may have ${item.may} of ${item.rule} and now has ${item.now}. Fix the new one, or one of the old ones.`])
  }
  const off = rules || revert || update || at(head, BASELINE) === started ? [] : wrong(mine, allowed, now, was, batch)
  if (off.length) said.push([BASELINE, undefined, `baseline.json can only shrink, to what is there: ${off.join(", ")}. Take main's version, then run scripts/lint --update.`])
  if (said.length) return fail(said.map(([file, line, message]) => message && (file ? `${file}${line ? ":" + line : ""}: ${message}` : message)), said)

  const good = update || batch ? [] : better(now, mine, was).filter((item) => (item.was === undefined ? value(now, item) > value(was(), item) : value(now, item) < value(was(), item)))
  if (good.length) return fail([
    "This makes the code better. Write it down so that it stays that way: run `scripts/lint --update` and commit baseline.json.",
    ...good.map((item) => (item.kind === "problems" ? `${item.area}: ${item.rule}, ${item.was} to ${item.now}` : item.was === undefined ? `${named(item.key)}: ${n(item.now)} lines, moved here` : `${named(item.key)}: ${n(item.was)} to ${n(item.now)} lines`)),
  ])
  console.log(update ? `Wrote ${BASELINE}.` : `Nothing got worse in ${areas.join(", ")}.`)
  return 0
}

function fail(messages, places = []) {
  for (const message of messages) console.log(message)
  if (process.env.GITHUB_ACTIONS !== "true") return 1
  if (!places.length) console.log(`::error title=lint::${messages.join(" ")}`)
  for (const [file, line, message] of places) console.log(`::error title=lint${file ? `,file=${file}` : ""}${line ? `,line=${line}` : ""}::${message}`)
  return 1
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main(process.argv.slice(2)) } catch (error) { console.error(error.message); process.exitCode = 2 }
}
