import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { ROOM, sizeOf } from "./lint.mjs"

const HERE = dirname(fileURLToPath(import.meta.url))
const lines = (count, name = "x") => Array.from({ length: count }, (_, i) => `export const ${name}${i} = ${i}`).join("\n") + "\n"
const body = (count) => `export function long(a: number) {\n${"  a += 1\n".repeat(count - 3)}  return a\n}\n`
const BIG = 3000, room = Math.max(ROOM.files.least, Math.floor(BIG * ROOM.files.part))

/** A repository with this linter and some code on main, and a way to try a pull request on it. */
function repository(t, code) {
  const root = mkdtempSync(join(tmpdir(), "remy-lint-test-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const env = { ...process.env, GITHUB_ACTIONS: "", GITHUB_HEAD_REF: "", CHECK_BASE: "", GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.test", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.test" }
  const git = (...args) => { const done = spawnSync("git", args, { cwd: root, encoding: "utf8", env }); assert.equal(done.status, 0, done.stderr); return done.stdout.trim() }
  const write = (files) => { for (const [path, text] of Object.entries(files)) { if (text === null) { rmSync(join(root, path)); continue } mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text) } }
  const lint = (args = [], extra = {}) => { const done = spawnSync(process.execPath, [join(root, "scripts/ci/lint/lint.mjs"), ...args], { cwd: root, encoding: "utf8", env: { ...env, ...extra } }); return { code: done.status, text: done.stdout + done.stderr } }
  const commit = () => { git("add", "-A"); git("commit", "-qm", "x", "--allow-empty") }
  const baseline = () => JSON.parse(readFileSync(join(root, "scripts/ci/lint/baseline.json"), "utf8"))
  cpSync(join(HERE, ".."), join(root, "scripts/ci"), { recursive: true, filter: (path) => !/node_modules|baseline\.json$/.test(path) })
  symlinkSync(join(HERE, "node_modules"), join(root, "scripts/ci/lint/node_modules"))
  write({ ".gitignore": "node_modules\n", ...code })
  git("init", "-qb", "main")
  assert.equal(lint([], { CHECK_BASE: (commit(), git("rev-parse", "HEAD")) }).code, 0)
  commit()
  git("update-ref", "refs/remotes/origin/main", "HEAD")
  return { write, lint, baseline, git, commit, pull: (files, branch = "fix") => { write(files); commit(); return lint([], { GITHUB_ACTIONS: "true", GITHUB_HEAD_REF: branch }) } }
}

test("comments and blank lines are free, and joining lines saves nothing", () => {
  assert.equal(sizeOf("// why\n\n/**\n * more\n */\nconst a = 1\n"), 1)
  assert.equal(sizeOf("/*\nno stars\n*/ const a = 1\n/**/ const b = 2\n * 3\n"), 3)
  assert.equal(sizeOf("x".repeat(240)), 2)
  assert.equal(sizeOf("x".repeat(241)), 3)
})

test("a listed file has a little room, and no more", (t) => {
  const repo = repository(t, { "brain/src/index.ts": lines(BIG) })
  assert.deepEqual(repo.baseline().files, { "brain/src/index.ts": BIG })
  assert.equal(repo.pull({ "brain/src/index.ts": lines(BIG + room) }).code, 0)
  const { code, text } = repo.pull({ "brain/src/index.ts": lines(BIG + room + 1) })
  assert.equal(code, 1)
  assert.match(text, /::error title=lint,file=brain\/src\/index\.ts::brain\/src\/index\.ts grew from 3,150 to 3,151 lines, and may have 3,150\. Put the new code in a file of its own/)
})

test("a change that doesn't grow a file isn't blamed for one main already let grow too far", (t) => {
  const repo = repository(t, { "brain/src/index.ts": lines(BIG) })
  repo.write({ "brain/src/index.ts": lines(BIG + room + 50) })
  repo.commit()
  assert.equal(repo.pull({ "brain/src/index.ts": lines(BIG + room + 50, "y") }).code, 0)
  assert.equal(repo.pull({ "brain/src/index.ts": lines(BIG + room + 40) }).code, 0)
  assert.equal(repo.pull({ "brain/src/index.ts": lines(BIG + room + 41) }).code, 1)
})

test("a new file or function over the limit fails, and so does a new problem, at its line", (t) => {
  const repo = repository(t, { "brain/src/a.ts": "export const old: any = 1\n" })
  const file = repo.pull({ "brain/src/new.ts": lines(1051) })
  assert.match(file.text, /new\.ts grew from 0 to 1,051 lines, and may have 1,050/)
  const long = repo.pull({ "brain/src/new.ts": body(191) })
  assert.match(long.text, /long in brain\/src\/new\.ts grew from 0 to 191 lines, and may have 190\. Take a step out/)
  const problem = repo.pull({ "brain/src/new.ts": "export const ok = 1\nexport async function save() {}\nexport function go() { save() }\n", "brain/src/a.ts": "// moved\nexport const old: any = 1\n" })
  assert.equal(problem.code, 1)
  assert.match(problem.text, /::error title=lint,file=brain\/src\/new\.ts,line=3::no-floating-promises/)
  assert.doesNotMatch(problem.text, /no-explicit-any/)
})

test("an improvement has to be written down, one command does it, and then it stays", (t) => {
  const repo = repository(t, { "brain/src/index.ts": lines(BIG), "brain/src/a.ts": "export const a: any = 1\nexport const b: any = 1\n" })
  const better = { "brain/src/index.ts": lines(BIG - 500), "brain/src/a.ts": "export const a: any = 1\nexport const b = 1\n" }
  repo.write(better)
  const told = repo.lint()
  assert.equal(told.code, 1)
  assert.match(told.text, /better[\s\S]*scripts\/lint --update[\s\S]*index\.ts: 3,000 to 2,500 lines[\s\S]*no-explicit-any, 2 to 1/)
  assert.equal(repo.lint(["--update"]).code, 0)
  assert.deepEqual(repo.baseline().files, { "brain/src/index.ts": BIG - 500 })
  assert.deepEqual(repo.baseline().problems.brain, { "no-explicit-any": 1 })
  assert.equal(repo.pull({}).code, 0)
  assert.equal(repo.pull({ "brain/src/index.ts": lines(BIG) }).code, 1)
})

test("a few lines less needn't be written down", (t) => {
  const repo = repository(t, { "brain/src/index.ts": lines(BIG) })
  assert.equal(repo.pull({ "brain/src/index.ts": lines(BIG - 5) }).code, 0)
})

test("the baseline can't be raised, removed, or changed along with the code", (t) => {
  const repo = repository(t, { "brain/src/index.ts": lines(BIG) })
  const path = "scripts/ci/lint/baseline.json", main = repo.baseline()
  const raised = repo.pull({ [path]: JSON.stringify({ ...main, files: { "brain/src/index.ts": 9000 } }), "brain/src/index.ts": lines(BIG + 1) })
  assert.equal(raised.code, 1)
  assert.match(raised.text, /can only shrink, to what is there: brain\/src\/index\.ts went up/)
  repo.git("reset", "-q", "--hard", "origin/main")
  assert.equal(repo.pull({ [path]: JSON.stringify({ ...main, files: { "brain/src/index.ts": 9000 } }) }).code, 1)
  repo.git("reset", "-q", "--hard", "origin/main")
  assert.match(repo.pull({ [path]: null }).text, /is missing/)
  repo.git("reset", "-q", "--hard", "origin/main")
  assert.match(repo.pull({ "scripts/ci/lint/swiftlint.yml": "only_rules: []\n", "brain/src/index.ts": lines(BIG + 1) }).text, /two pull requests/)
})

test("new rules need a baseline that covers what they find", (t) => {
  const repo = repository(t, { "brain/src/a.ts": "debugger\n" })
  const path = "scripts/ci/lint/oxlint.json", rules = readFileSync(join(HERE, "oxlint.json"), "utf8").replace('"rules": {', '"rules": { "eslint/no-debugger": "error",')
  assert.match(repo.pull({ [path]: rules }).text, /may have 0 of no-debugger and now has 1/)
  repo.git("reset", "-q", "--hard", "origin/main")
  repo.write({ [path]: rules, "scripts/ci/lint/baseline.json": null })
  assert.equal(repo.lint().code, 0)
  assert.equal(repo.pull({}).code, 0)
})

test("a long file can be moved or split, even when the parts are still long, but not grown that way", (t) => {
  const repo = repository(t, { "brain/src/index.ts": lines(BIG) })
  repo.write({ "brain/src/index.ts": lines(BIG - 1500), "brain/src/parts.ts": lines(1500, "y") })
  assert.match(repo.lint().text, /parts\.ts: 1,500 lines, moved here/)
  assert.equal(repo.lint(["--update"]).code, 0)
  assert.deepEqual(repo.baseline().files, { "brain/src/index.ts": 1500, "brain/src/parts.ts": 1500 })
  assert.equal(repo.pull({}).code, 0)
  repo.git("reset", "-q", "--hard", "origin/main")
  assert.match(repo.pull({ "brain/src/parts.ts": lines(1500, "y") }).text, /parts\.ts grew from 0 to 1,500/)
})

test("a long file or function can move after main used some of the room", (t) => {
  const repo = repository(t, { "brain/src/index.ts": lines(BIG), "brain/src/feed.ts": lines(1300, "y"), "brain/src/a.ts": body(300) })
  repo.write({ "brain/src/index.ts": lines(BIG + 100), "brain/src/a.ts": body(320) })
  repo.commit()
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD")
  repo.write({ "brain/src/feed.ts": null, "brain/src/mail/feed.ts": lines(1300, "y"), "brain/src/a.ts": body(320).replace("long", "longer") })
  assert.match(repo.lint().text, /mail\/feed\.ts: 1,300 lines, moved here/)
  assert.equal(repo.lint(["--update"]).code, 0)
  assert.equal(repo.pull({}).code, 0)
})

test("a change isn't asked to write down what others grew over the limit", (t) => {
  const repo = repository(t, { "brain/src/a.ts": body(150), "brain/src/b.ts": "export const b = 1\n" })
  repo.write({ "brain/src/a.ts": body(200) })
  repo.commit()
  assert.equal(repo.pull({ "brain/src/b.ts": "export const b = 2\n" }).code, 0)
})

test("nothing can be hidden from the linter without that counting", (t) => {
  const repo = repository(t, { "brain/src/a.ts": "export const a = 1\n" })
  const bad = "export const b: any = 1\n"
  for (const off of ["/* eslint-disable */", "/* oxlint-disable */", "// oxlint-disable-next-line", "// swiftlint: disable all"]) {
    assert.match(repo.pull({ "brain/src/b.ts": `${off}\n${bad}` }).text, /b\.ts,line=1::linter-off/, off)
    repo.git("reset", "-q", "--hard", "origin/main")
  }
  for (const path of ["brain/src/vendor/b.ts", "brain/src/b.mts"]) {
    assert.match(repo.pull({ [path]: bad }).text, /no-explicit-any/, path)
    repo.git("reset", "-q", "--hard", "origin/main")
  }
  repo.write({ "brain/src/b.ts": bad })
  repo.git("add", "-A")
  assert.match(repo.pull({ "brain/src/.gitignore": "b.ts\n" }).text, /no-explicit-any/)
})

test("the app's text keeps to its four sizes, and letters in a picture are sized with it", (t) => {
  const repo = repository(t, { "nodes/mac/Home/src/old.tsx": `export const old = "text-[11px]"\n` })
  assert.deepEqual(repo.baseline().problems.home, { "text-size": 1 })
  const tried = (path, text) => { const done = repo.pull({ ["nodes/mac/Home/src/" + path]: text }); repo.git("reset", "-q", "--hard", "origin/main"); return done }
  const code = [`"flex text-[14px]"`, `"hover:text-xs"`, `"text-base/5"`, `"text-meta"`, `"text-[0.8rem]"`, `{ fontSize: 11 }`, `{ fontSize: "11px" }`, `"font:14px/1.5 Inter"`]
  const css = ["font-size: 12.5px", "font: 600 19px/1.6 Inter", "font-size: var(--text-xs)", "font-size: clamp(17px, 5vw, 21px)"]
  const inCode = tried("a.tsx", code.map((value, i) => `export const a${i} = ${value}\n`).join("")).text, inCss = tried("a.css", css.map((value) => `.a { ${value}; }\n`).join("")).text
  code.forEach((value, i) => assert.match(inCode, new RegExp(`a\\.tsx,line=${i + 1}::text-size: .+ isn't one of the app's four text sizes`), value))
  css.forEach((value, i) => assert.match(inCss, new RegExp(`a\\.css,line=${i + 1}::text-size`), value))
  assert.equal(tried("a.tsx", `export const a = ["text-small text-body text-lead text-display text-[13px] text-[42cqw] text-[#111111] text-muted-foreground", { fontSize: 12 }, "font:15px/1.5 Inter"]\n`).code, 0)
  assert.equal(tried("a.css", "@theme { --text-xs: 11px; }\n.a { font: 600 22px/28px Inter; font-size: 0.9em; color: var(--text-muted); }\n").code, 0)
  assert.equal(tried("a.test.tsx", `export const a = "text-xs"\n`).code, 0)
})

test("a batch of improvements passes, and so does a revert of one", (t) => {
  const repo = repository(t, { "brain/src/a.ts": "export const a: any = 1\nexport const b: any = 1\n" })
  const old = repo.baseline(), better = { "brain/src/a.ts": "export const a = 1\nexport const b = 1\n" }
  assert.equal(repo.pull(better).code, 1)
  repo.git("reset", "-q", "--hard", "origin/main")
  assert.equal(repo.pull(better, "land/1-2-x").code, 0)
  repo.git("reset", "-q", "--hard", "origin/main")
  const low = { ...old, problems: { ...old.problems, brain: { "no-explicit-any": 1 } } }
  assert.equal(repo.pull({ "scripts/ci/lint/baseline.json": JSON.stringify(low) }, "land/1-2-x").code, 0)
  repo.git("reset", "-q", "--hard", "origin/main")
  repo.write(better)
  assert.equal(repo.lint(["--update"]).code, 0)
  repo.commit()
  const back = { "brain/src/a.ts": "export const a: any = 1\nexport const b: any = 1\n", "scripts/ci/lint/baseline.json": JSON.stringify(old, null, 2) + "\n" }
  assert.equal(repo.pull(back, "revert-1-fix").code, 0)
  repo.git("reset", "-q", "--hard", "HEAD^")
  assert.equal(repo.pull(back).code, 1)
})

test("a baseline that says less than what is there fails now, not in the next change", (t) => {
  const repo = repository(t, { "brain/src/index.ts": lines(BIG) })
  const { files, ...rest } = repo.baseline()
  assert.match(repo.pull({ "scripts/ci/lint/baseline.json": JSON.stringify({ files: {}, ...rest }) }).text, /index\.ts is lower than what is there/)
  repo.git("reset", "-q", "--hard", "origin/main")
  repo.write({ "scripts/ci/lint/baseline.json": null, "brain/src/index.ts": lines(BIG + 1) })
  assert.match(repo.lint().text, /is missing/)
})

test("after a conflict, main's baseline and one command are enough", (t) => {
  const repo = repository(t, { "brain/src/index.ts": lines(BIG), "brain/src/feed.ts": lines(2000, "y") })
  const branch = (name, files) => { repo.git("checkout", "-qb", name, "main"); repo.write(files); assert.equal(repo.lint(["--update"]).code, 0); repo.commit() }
  branch("theirs", { "brain/src/feed.ts": lines(1500, "y") })
  branch("mine", { "brain/src/index.ts": lines(BIG - 500) })
  repo.git("update-ref", "refs/remotes/origin/main", "theirs")
  repo.git("merge", "-q", "-X", "theirs", "theirs")
  repo.git("checkout", "theirs", "--", "scripts/ci/lint/baseline.json")
  assert.equal(repo.lint(["--update"]).code, 0)
  assert.deepEqual(repo.baseline().files, { "brain/src/feed.ts": 1500, "brain/src/index.ts": 2500 })
})

test("a change to other code runs nothing", (t) => {
  const repo = repository(t, { "brain/src/a.ts": "export const a = 1\n" })
  assert.match(repo.pull({ "brain/README.md": "x\n", "brain/test/a.test.ts": "const a: any = 1\n" }).text, /Nothing the linters read/)
})
