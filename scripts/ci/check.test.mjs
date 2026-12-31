import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { affected, contentTime, filesOf, inputHash, later, proves, reads, ROOT, workingTree } from "./check.mjs"
import { checks } from "./checks.mjs"
import { runNodeTests } from "./node-tests.mjs"
import { active } from "./quarantine.mjs"

/** Everything here, committed or not, as the checks see it. */
const everything = filesOf(workingTree())
const tree = (files) => Object.entries(files).map(([path, sha]) => [path, `100644 blob ${sha}`])
const base = { "brain/src/index.ts": "1", "brain/src/bot-templates.ts": "1", "nodes/mac/Sources/Remy/HomeLink.swift": "1", "nodes/mac/Home/src/shell.tsx": "1",
  "nodes/mac/README.md": "1", "vendor/t3code/apps/server/src/x.ts": "1", "scripts/ci/check.mjs": "1" }
const after = (changed) => affected(tree(base), tree({ ...base, ...changed })).sort()

test("a change runs the checks that read it, and no others", () => {
  assert.deepEqual(after({ "brain/src/index.ts": "2" }), ["brain", "journeys", "lint", "test-isolation"])
  assert.deepEqual(after({ "nodes/mac/README.md": "2" }), ["test-isolation"])
  assert.deepEqual(after({ "vendor/t3code/apps/server/src/x.ts": "2" }), ["code-server-core"])
  assert.deepEqual(after({}), [])
})

test("a file two parts of the app share runs both parts' checks", () => {
  assert.deepEqual(after({ "nodes/mac/Sources/Remy/HomeLink.swift": "2" }), ["home", "home-budget", "journeys", "lint", "swift", "test-isolation"])
  assert.deepEqual(after({ "brain/src/bot-templates.ts": "2" }), ["brain", "code-server-core", "home", "home-budget", "journeys", "lint", "runner-core", "test-isolation"])
  assert.deepEqual(after({ "brain/src/core-contract.ts": "2" }), ["brain", "code-server-core", "home", "home-budget", "journeys", "lint", "runner-core", "test-isolation"])
  assert.deepEqual(after({ "brain/src/core/work.ts": "2" }), ["brain", "code-server-core", "home", "home-budget", "journeys", "lint", "runner-core", "test-isolation"])
  assert.ok(after({ "nodes/mac/package.json": "1" }).includes("journeys"), "settings above a folder whose packages it needs")
})

test("both adapters follow real Core changes, including removals, without running for every Brain edit", () => {
  assert.ok(checks["runner-core"].testFiles.includes("test/core.test.ts"))
  assert.ok(checks["code-server-core"].testFiles.includes("test/core.e2e.test.mjs"))
  const adapters = (before, after) => affected(tree(before), tree(after)).filter((id) => id.endsWith("-core")).sort()
  for (const path of ["brain/src/core/work.ts", "brain/src/core/runners.ts", "brain/src/core-contract.ts", "brain/src/phone/audio.ts",
    "brain/package.json", "brain/pnpm-lock.yaml", "brain/tsconfig.json", "runner/test/core-brain.ts"]) {
    const old = { [path]: "1" }, changed = { [path]: "2" }
    for (const [a, b] of [[old, changed], [{}, changed], [old, {}]]) {
      assert.deepEqual(adapters(a, b), ["code-server-core", "runner-core"], path)
    }
    assert.deepEqual(adapters(old, old), [], path)
  }
  for (const path of ["brain/src/index.ts", "brain/test/core.test.ts", "brain/README.md", "nodes/mac/Home/src/shell.tsx", "runner/pc/setup.ps1"]) {
    assert.deepEqual(adapters({}, { [path]: "1" }), [], path)
  }
  assert.deepEqual(adapters({}, { "runner/test/core.test.ts": "1" }), ["runner-core"])
  assert.deepEqual(adapters({}, { "nodes/mac/CodeServer/test/core.e2e.test.mjs": "1" }), ["code-server-core"])
})

test("adding, removing or changing the mode of a file counts as a change", () => {
  const { "brain/src/index.ts": _, ...without } = base
  assert.ok(affected(tree(base), tree(without)).includes("brain"))
  assert.ok(affected(tree(without), tree(base)).includes("brain"))
  assert.notEqual(inputHash(checks.brain, [["brain/run.sh", "100644 blob 1"]]), inputHash(checks.brain, [["brain/run.sh", "100755 blob 1"]]))
})

test("a change to how checks run runs every check", () => {
  assert.deepEqual(after({ "scripts/ci/check.mjs": "2" }), Object.keys(checks).sort())
})

test("a change to the list of checks repeats only the checks it changed", () => {
  const listed = { ...base, "scripts/ci/checks.mjs": "1" }, edited = { ...base, "scripts/ci/checks.mjs": "2" }
  assert.deepEqual(affected(tree(listed), tree(edited)).sort(), Object.keys(checks).sort())
  assert.equal(inputHash(checks.brain, tree(listed)), inputHash(checks.brain, tree(edited)))
  assert.notEqual(inputHash(checks.brain, tree(base)), inputHash({ ...checks.brain, steps: [["true"]] }, tree(base)))
  const pnpm = checks.brain.install
  const before = inputHash(checks.journeys, tree(base))
  try { checks.brain.install = { run: "other" }; assert.notEqual(inputHash(checks.journeys, tree(base)), before) } finally { checks.brain.install = pnpm }
})

test("a file's build time comes from its content alone, in whole seconds and in the past", () => {
  const times = Array.from({ length: 2000 }, (_, i) => contentTime(`let x = ${i}`))
  assert.equal(contentTime(Buffer.from("let x = 7")), times[7])
  assert.notEqual(contentTime(Buffer.from("let x = 7", "utf16le")), times[7])
  assert.ok(new Set(times).size > 1990)
  for (const t of times) assert.ok(Number.isInteger(t) && t < Date.parse("2020-01-01") / 1000)
})

test("a settings file above or beside a check's code runs it, and a document doesn't", () => {
  for (const file of ["scripts/check", ".gitattributes", "package.json", "pnpm-workspace.yaml", ".npmrc"]) assert.deepEqual(after({ [file]: "1" }), Object.keys(checks).sort(), file)
  assert.ok(after({ "nodes/mac/GNUmakefile": "1" }).includes("swift"))
  assert.ok(!after({ "nodes/mac/GNUmakefile": "1" }).includes("brain"))
  assert.deepEqual(after({ "AGENTS.md": "1" }), ["test-isolation"])
  assert.ok(after({ "brain/src/.gitattributes": "1" }).includes("home"))
  assert.ok(!after({ "admin/.gitattributes": "1" }).includes("home"))
})

test("a file that would be imported instead of an input runs the check", () => {
  for (const file of ["brain/src/bot-templates.js", "brain/src/bot-templates.mjs"]) assert.deepEqual(after({ [file]: "1" }), ["brain", "code-server-core", "home", "home-budget", "journeys", "lint", "runner-core", "test-isolation"], file)
  assert.ok(!after({ "brain/src/bot-templates-old.ts": "1" }).includes("home"))
})

test("only a successful ci.yml job that a person started here, and that recorded these files, proves a check", () => {
  const person = { type: "User" }, here = { id: 1 }
  const run = { path: ".github/workflows/ci.yml", repository: here, head_repository: here, head_branch: "fix", actor: person, triggering_actor: person }
  const job = { name: "brain", conclusion: "success", steps: [{ name: "Record passed-brain-abc", conclusion: "success" }] }
  const proven = (r = {}, j = {}) => proves({ ...run, ...r }, [{ ...job, ...j }], "brain", "passed-brain-abc")
  assert.equal(proven(), true)
  assert.equal(proven({ head_repository: { id: 2 } }), false)
  assert.equal(proven({ head_repository: null }), false)
  assert.equal(proven({ path: ".github/workflows/other.yml" }), false)
  assert.equal(proven({ actor: { type: "Bot" } }), false)
  assert.equal(proven({ triggering_actor: { type: "Bot" } }), true)
  const bot = { actor: { type: "Bot" }, head_branch: "main" }
  assert.equal(proven({ ...bot, event: "push" }), true)
  assert.equal(proven({ ...bot, event: "pull_request" }), false)
  assert.equal(proven({ ...bot, event: "push", head_repository: { id: 2 } }), false)
  assert.equal(proven({ head_branch: "dependabot/npm/x" }), false)
  assert.equal(proven({}, { conclusion: "failure" }), false)
  assert.equal(proven({}, { name: "home" }), false)
  assert.equal(proven({}, { steps: [{ name: "Record passed-brain-abd", conclusion: "success" }] }), false)
  assert.equal(proven({}, { steps: [{ name: "Record passed-brain-abc", conclusion: "skipped" }] }), false)
})

test("no symbolic links, which would hide a change to what they point at", () => {
  assert.deepEqual(everything.filter(([, entry]) => entry.startsWith("120000")).map(([path]) => path), [])
})

test("only Mac checks wait, and never on main or in a batch", () => {
  const mac = { os: "macos" }, after = { afterMerge: "Linux covers it" }
  assert.ok(later(mac, { event: "pull_request", draft: true }))
  assert.equal(later(mac, { event: "pull_request", draft: false }), undefined)
  assert.equal(later({}, { event: "pull_request", draft: true }), undefined)
  assert.ok(later(after, { event: "pull_request", draft: false }))
  for (const check of [mac, after]) {
    assert.equal(later(check, { event: "push" }), undefined)
    assert.equal(later(check, { event: "schedule" }), undefined)
    assert.equal(later(check, { event: "pull_request", draft: true, branch: "land/1-2-x" }), undefined)
  }
})

test("every input is a real path, so a rename can't quietly stop a check", () => {
  const files = everything
  for (const [id, check] of Object.entries(checks)) for (const input of check.inputs) {
    const path = input.replace(/^!/, "")
    assert.ok(files.some(([file]) => path === "" || file === path || (path.endsWith("/") && file.startsWith(path))), `${id} reads ${input}, which isn't in the repository`)
  }
})

test("a check reads every repository file its own code imports", () => {
  const files = everything.map(([path]) => path), known = new Set(files)
  const missing = []
  for (const [id, check] of Object.entries(checks)) {
    if (!check.cwd || check.os === "macos") continue
    const code = /\.(m?[jt]sx?|cts)$/
    const suites = check.testFiles?.map((file) => check.cwd + "/" + file)
    const roots = files.filter((f) => f.startsWith(check.cwd + "/") && code.test(f) && (!suites || !/\.test\.[^.]+$/.test(f) || suites.includes(f)))
    const queue = roots.map((file) => ({ file })), queued = new Set(roots)
    for (let next; (next = queue.shift());) {
      const { file, globbed } = next
      let text = readFileSync(join(ROOT, file), "utf8")
      // The type checker doesn't follow a glob, so what it loads needs only the imports that remain when it runs.
      if (globbed) text = text.replace(/^(?:import|export) type [^"']*?from\s*["'][^"']+["']/gm, "")
      for (const [, glob, spec] of text.matchAll(/(?:from\s+|import\s*\(?\s*|(import\.meta\.glob)(?:<.*>)?\(\s*)["']((?:\.|@\/)[^"']+)["']/g)) {
        // "@/" is Home's name for its src folder.
        if (spec.startsWith("@/") && !file.startsWith("nodes/mac/Home/")) continue
        const target = join(...(spec.startsWith("@/") ? ["nodes/mac/Home/src", spec.slice(2)] : [file, "..", spec])).replace(/\?.*$/, "")
        const found = [target, target + ".ts", target + ".tsx"].find((t) => known.has(t))
        if (!found) continue
        if (!reads(check, found)) missing.push(`${id}: ${file} imports ${found}`)
        const loaded = globbed || !!glob, key = loaded ? `${found} globbed` : found
        if (code.test(found) && !queued.has(found) && !queued.has(key)) { queued.add(key); queue.push({ file: found, globbed: loaded }) }
      }
    }
  }
  assert.deepEqual(missing, [])
})

async function run(files, options) {
  const cwd = mkdtempSync(join(tmpdir(), "remy-node-tests-"))
  const lines = []
  try {
    mkdirSync(join(cwd, "test"))
    for (const [name, code] of Object.entries(files)) writeFileSync(join(cwd, "test", name), `import { test } from "node:test"\nimport assert from "node:assert/strict"\n${code}`)
    const result = await runNodeTests({ cwd, files: Object.keys(files).map((f) => "test/" + f), log: (line) => lines.push(line), ...options })
    return { ...result, text: lines.join("\n") }
  } finally { rmSync(cwd, { recursive: true, force: true }) }
}

test("a split file runs each of its tests once", async () => {
  const { ok, tests } = await run({ "many.test.mjs": "for (let i = 0; i < 10; i++) test(`t${i}`, () => {})" }, { split: { "test/many.test.mjs": 3 } })
  assert.equal(ok, true)
  assert.deepEqual(tests.map((t) => t.name).sort(), Array.from({ length: 10 }, (_, i) => `t${i}`))
})

test("a split file whose tests change order between loads fails", async () => {
  const code = `const bad = () => test("bad", () => assert.fail("x")), good = () => test("good", () => {})
if (JSON.parse(process.env.REMY_TEST_RUN).part === 0) { good(); bad() } else { bad(); good() }`
  const { ok, text } = await run({ "order.test.mjs": code }, { split: { "test/order.test.mjs": 2 } })
  assert.equal(ok, false)
  assert.match(text, /same order/)
  assert.equal((await run({ "order.test.mjs": code.replace('"bad"', '"good"') }, { split: { "test/order.test.mjs": 2 } })).ok, false)
})

test("a quarantine can't forgive two tests of one name", async () => {
  const files = { "same.test.mjs": "test('case', () => assert.fail('x')); test('case', () => assert.fail('y'))" }
  assert.equal((await run(files, { flaky: [{ file: "test/same.test.mjs", test: "case", issue: "KAR-1" }] })).ok, false)
})

test("no test files, or a file without tests, fails", async () => {
  assert.equal((await run({})).ok, false)
  assert.equal((await run({ "ok.test.mjs": "test('ok', () => {})", "empty.test.mjs": "" })).ok, false)
})

test("a failure in one part of a split file fails the check and is named", async () => {
  const { ok, text } = await run({ "many.test.mjs": "for (let i = 0; i < 6; i++) test(`t${i}`, () => assert.notEqual(i, 4))" }, { split: { "test/many.test.mjs": 3 } })
  assert.equal(ok, false)
  assert.match(text, /✗ t4/)
  assert.doesNotMatch(text, /flaky/)
})

test("a file that passes but doesn't exit fails quickly and says what holds it", async () => {
  const started = Date.now()
  const { ok, text } = await run({ "leak.test.mjs": "test('ok', () => { setTimeout(() => {}, 60_000) })" }, { idleMs: 500 })
  assert.equal(ok, false)
  assert.match(text, /did not exit/)
  assert.match(text, /setTimeout 60000 ms[\s\S]*leak\.test\.mjs/)
  assert.ok(Date.now() - started < 20_000)
})

test("a file that crashes, or stops before its tests finish, fails", async () => {
  assert.equal((await run({ "crash.test.mjs": "test('ok', () => {}); setImmediate(() => process.exit(0))\nawait new Promise(() => {})" })).ok, false)
  assert.equal((await run({ "throws.test.mjs": "throw new Error('no')" })).ok, false)
})

test("a test that never ends fails and is named", async () => {
  const { ok, text } = await run({ "pending.test.mjs": "test('never', () => new Promise(() => { setInterval(() => {}, 100) }))" }, { stuckMs: 1000 })
  assert.equal(ok, false)
  assert.match(text, /No test finished for 1 s. Still running: never/)
  const quiet = await run({ "quiet.test.mjs": "test('never', (t) => { t.mock.method(console, 'error', () => {}); return new Promise(() => { setInterval(() => {}, 100) }) })" }, { stuckMs: 1000 })
  assert.match(quiet.text, /Still running: never/)
})

test("an abort reaches a request that only waits for it, even after garbage collection", async () => {
  const code = `import { setFlagsFromString } from "node:v8"
import { runInNewContext } from "node:vm"
setFlagsFromString("--expose-gc")
const gc = runInNewContext("gc")
test("aborted", async () => {
  const stop = new AbortController()
  const wait = (request) => new Promise((_, reject) => request.signal.addEventListener("abort", () => reject(new Error("stopped"))))
  const waiting = wait(new Request("https://example.test", { signal: stop.signal }))
  for (let i = 0; i < 5; i++) { await new Promise((done) => setTimeout(done, 5)); gc() }
  stop.abort()
  await assert.rejects(waiting, /stopped/)
  assert.ok(new Request("https://example.test").clone() instanceof Request)
  class Mine extends Request {}
  assert.ok(new Mine("https://example.test") instanceof Mine)
})`
  assert.equal((await run({ "abort.test.mjs": code })).ok, true)
})

test("a failure that goes away on a second run still fails, and is called flaky", async () => {
  const mark = join(mkdtempSync(join(tmpdir(), "remy-flaky-")), "ran")
  const { ok, text } = await run({ "sometimes.test.mjs": `import { existsSync, writeFileSync } from "node:fs"\ntest("sometimes", () => { const again = existsSync(${JSON.stringify(mark)}); writeFileSync(${JSON.stringify(mark)}, ""); assert.ok(again) })` })
  assert.equal(ok, false)
  assert.match(text, /flaky/)
})

test("a quarantined test runs and is reported, and only it is forgiven", async () => {
  const files = { "two.test.mjs": "test('known', () => assert.fail('x')); test('other', () => {})" }
  const known = [{ test: "known", issue: "KAR-1" }]
  const one = await run(files, { flaky: known })
  assert.equal(one.ok, true)
  assert.match(one.text, /Quarantined test failed: known/)
  assert.equal((await run({ "two.test.mjs": files["two.test.mjs"].replace("() => {}", "() => assert.fail('y')") }, { flaky: known })).ok, false)
})

test("quarantine ends by itself within 14 days", () => {
  const entry = { check: "brain", file: "test/t.test.ts", test: "t", issue: "KAR-1", since: "2026-12-01", until: "2026-12-10" }
  assert.equal(active([entry], "brain", Date.parse("2026-12-10T12:00:00Z")).length, 1)
  assert.equal(active([entry], "brain", Date.parse("2026-12-11T12:00:00Z")).length, 0)
  assert.equal(active([entry], "home", Date.parse("2026-12-10T12:00:00Z")).length, 0)
  assert.throws(() => active([{ ...entry, until: "2027-01-10" }], "brain"), /14 days/)
  assert.throws(() => active([{ ...entry, issue: undefined }], "brain"), /needs "issue"/)
  assert.throws(() => active([{ ...entry, until: "2026-11-30" }], "brain"), /14 days/)
  assert.throws(() => active([{ ...entry, until: "2026-12-15" }], "brain"), /14 days/)
  assert.throws(() => active([{ ...entry, since: "2026-11-31" }], "brain"), /isn't a date/)
  assert.throws(() => active([{ ...entry, file: undefined }], "brain"), /needs "file"/)
  assert.equal(active([{ ...entry, check: "swift", file: undefined }], "swift", Date.parse("2026-12-02")).length, 1)
  assert.equal(active([entry], "brain", Date.parse("2026-11-30T12:00:00Z")).length, 0)
})
