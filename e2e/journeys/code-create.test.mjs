import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { stripTypeScriptTypes } from "node:module"
import { join } from "node:path"
import { after, before, test } from "node:test"
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"

const ANSWER = /is a small HTTP service that stores short notes/
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim()
let rig, me

const until = async (what, look, limit = 30_000) => {
  for (const started = Date.now(); Date.now() - started < limit; await new Promise((done) => setTimeout(done, 50))) { const found = await look(); if (found) return found }
  assert.fail(what + " did not happen within " + limit / 1000 + " s")
}
const get = (query) => rig.mac.ask({ type: "core.get", query })
const change = (command) => rig.mac.ask({ type: "core.change", key: randomUUID(), command })
/** A conversation as the Brain has it. */
const thread = async (id) => {
  const read = await get({ op: "read", kind: "thread", id })
  return { ...read.changes.find(({ kind }) => kind === "thread").object, runs: read.changes.filter(({ kind }) => kind === "run").map(({ object }) => object),
    said: read.events.flatMap(({ body }) => body.type === "message" ? [body.from + ": " + body.text] : []) }
}
const ended = (id, state, limit) => until("the task being " + state, async () => { const one = await thread(id); return one.state === state && one }, limit)
const working = (words) => until("Codex working on “" + words + "”", () => rig.mac.code.codexFrames().some(({ direction, frame }) => direction === "in" && frame.method === "turn/start" && JSON.stringify(frame.params).includes(words)))
/** How often Codex was given exactly these words. */
const given = (words) => rig.mac.code.codexFrames().filter(({ direction, frame }) => direction === "in" && frame.method === "turn/start" && JSON.stringify(frame.params.input).includes(words)).length
const main = () => me.page.getByRole("main")
const start = async (words) => {
  await me.go("Create")
  const box = main().getByRole("textbox", { name: "Ask Remy", exact: true })
  await box.fill(words)
  await main().getByRole("button", { name: "Send", exact: true }).and(me.page.locator(":enabled")).waitFor()
  await box.press("Enter")
  return until("“" + words + "” being kept", async () => (await get({ op: "list", kind: "thread" })).changes.find(({ object }) => object.title === words)?.object.id)
}
const onThisMac = async () => { await me.go("Create"); await me.page.getByRole("button", { name: "On this Mac" }).click() }
const listed = (words) => me.page.getByRole("navigation", { name: "Projects" }).getByRole("button", { name: new RegExp("^" + words) })
const task = () => me.page.getByRole("region", { name: "Coding task" })
const worktrees = () => git(rig.panel.folder, "worktree", "list", "--porcelain").match(/^worktree .*/gm).map((line) => line.slice(9))
const configSource = (folder) => readFileSync(join(folder, "src/config.ts"), "utf8")
const load = async (source) => (await import("data:text/javascript," + encodeURIComponent(stripTypeScriptTypes(source)))).loadConfig
const checkPort = (loadConfig) => {
  assert.equal(loadConfig({}).port, 4000)
  assert.equal(loadConfig({ PORT: "8080" }).port, 8080)
  assert.equal(loadConfig({ PORT: "0" }).port, 0)
  assert.throws(() => loadConfig({ PORT: "" }), /PORT must not be empty/, "an empty port was accepted")
  assert.throws(() => loadConfig({ PORT: " \t" }), /PORT must not be empty/, "a blank port was accepted")
}
const goOffline = async () => { rig.mac.setOnline(false); await until("the Mac being offline", () => !rig.mac.features) }
const goOnline = async () => { rig.mac.setOnline(true); await until("the Mac being online", () => rig.mac.features) }
const codexStopped = () => until("Codex being stopped", () => { const turns = rig.mac.code.codexFrames().filter(({ direction, frame }) => direction === "out" && frame.method === "turn/completed"); return turns.at(-1)?.frame.params.turn.status === "interrupted" })

before(async () => {
  rig = await startRig({ core: true, code: { signedIn: true, harness: true, slowSeconds: 6 } })
  git(rig.panel.folder, "remote", "set-url", "origin", "https://github.com/rig-person/notes-api.git")
  me = await person(rig, { width: 1263, height: 686, dark: true })
})
after(async () => { await me?.close(); await rig?.stop() })

test("he opens a project on this Mac, and Create can use it", async () => {
  await onThisMac()
  await me.page.getByRole("button", { name: /^Choose (folder|project)/ }).first().click()
  const menu = me.page.getByRole("button", { name: "Choose folder…" })
  if (await menu.isVisible().catch(() => false)) await menu.click()
  await until("the Mac offering the folder", () => rig.mac.frames.some(({ to, message }) => to === "brain" && message.type === "runner.hello" && message.folders?.some(({ repo }) => repo === "rig-person/notes-api")))
})

test("a task for an issue, begun in Create, changes files on this Mac and says there where it came from", async () => {
  const words = "Fix src/config.ts so an empty port is refused"
  const before_ = [git(rig.panel.folder, "status", "--short"), git(rig.panel.folder, "rev-parse", "HEAD")]
  const original = configSource(rig.panel.folder)
  const existing = worktrees()
  const project = (await get({ op: "list", kind: "project" })).changes.find(({ object }) => object.name === "notes-api").object.id
  const { made: issue } = await change({ op: "issue.create", issue: { title: "Empty port", project } })
  const mac = (await get({ op: "open" })).changes.find(({ kind, object }) => kind === "runner" && object.id !== "brain").object
  const { made } = await change({ op: "thread.create", issue, runner: mac.id, text: words })
  const done = await ended(made, "done")
  assert.match(done.said.join("\n"), /I changed `src\/config\.ts`[^]*is a small HTTP service that stores short notes/)
  const created = worktrees().filter((folder) => !existing.includes(folder))
  assert.equal(created.length, 1, "the task should have its own checkout")
  const [folder] = created
  const diff = git(folder, "diff", "--", "src/config.ts")
  const issueComment = diff.match(/^\+\/\/ .*NOTES-1: Empty port.*$/m)?.[0]
  assert.ok(issueComment, "the issue context should reach the task's edit")
  for (const [label, source] of [["original", original], ["comment only", original + issueComment.slice(1) + "\n"]]) {
    const loadConfig = await load(source)
    assert.throws(() => checkPort(loadConfig), {
      code: "ERR_ASSERTION", message: "Missing expected exception: an empty port was accepted",
    }, label)
  }
  checkPort(await load(configSource(folder)))
  assert.equal(configSource(rig.panel.folder), original)
  assert.deepEqual([git(rig.panel.folder, "status", "--short"), git(rig.panel.folder, "rev-parse", "HEAD")], before_, "his own folder changed")
  await onThisMac()
  await listed("Empty port").click()
  await task().getByRole("log").getByText(ANSWER).waitFor()
  await me.shot("create-on-this-mac")
  await task().getByRole("button", { name: /^Open in Create, Remy, / }).click()
  await main().getByRole("log", { name: "Conversation" }).getByText("is a small HTTP service").first().waitFor()
  await me.shot("create-conversation")
})

test("he writes a task in Create, and a follow-up reaches the same task on this Mac", async () => {
  const id = await start("Describe the seed script")
  await ended(id, "done")
  await me.page.getByRole("button", { name: /Describe the seed script/ }).first().click()
  await main().getByRole("textbox").first().fill("Now describe the router")
  await me.page.keyboard.press("Enter")
  await until("the second answer", async () => { const one = await thread(id); return one.state === "done" && one.said.some((line) => /Earlier you asked: "Describe the seed script"/.test(line)) })
  await onThisMac()
  await listed("Describe the seed script").waitFor()
  assert.equal(await listed("Describe the seed script").count(), 1)
})

test("a task goes on while the connection is lost, and Create has its answer once afterwards", async () => {
  const id = await start("Explain the store slowly")
  await working("Explain the store slowly")
  await goOffline()
  await until("Codex finishing", () => rig.mac.code.codexFrames().at(-1)?.frame?.method === "turn/completed")
  await goOnline()
  const { said } = await ended(id, "done")
  assert.equal(said.filter((line) => ANSWER.test(line)).length, 1)
  assert.equal(given("Explain the store slowly"), 1)
})

test("a task goes on by itself after the coding helper dies", async () => {
  const id = await start("Explain the config slowly")
  await working("Explain the config slowly")
  await rig.mac.code.kill("helper")
  const { runs } = await ended(id, "done", 60_000)
  assert.equal(runs.length, 1)
  assert.equal(given("Explain the config slowly"), 1, "his words went to Codex twice")
})

test("Stop in Create ends the work on this Mac", async () => {
  const id = await start("Explain the parser slowly")
  await working("Explain the parser slowly")
  await me.page.getByRole("button", { name: /Explain the parser slowly/ }).first().click()
  await main().getByRole("button", { name: "Stop", exact: true }).click()
  await ended(id, "stopped", 10_000)
  await codexStopped()
})

test("Stop on this Mac ends the work in Create", async () => {
  const id = await start("Explain the server slowly")
  await working("Explain the server slowly")
  await onThisMac()
  await listed("Explain the server slowly").click()
  await task().getByRole("button", { name: "Stop", exact: true }).click()
  await ended(id, "stopped", 10_000)
  await codexStopped()
})

test("a Stop pressed while this Mac's helper is down ends the work before it can go on", async () => {
  const id = await start("Explain the schema slowly")
  await working("Explain the schema slowly")
  const turns = () => rig.mac.code.codexFrames().filter(({ direction, frame }) => direction === "in" && frame.method === "turn/start").length
  const had = turns()
  await Promise.all([rig.mac.code.kill("helper"), change({ op: "run.stop", thread: id })])
  await ended(id, "stopped")
  await new Promise((done) => setTimeout(done, 3_000))
  assert.equal(turns(), had, "Codex went on with stopped work")
})

test("a Stop pressed on this Mac while its helper is down ends the work in Create before it can go on", async () => {
  const id = await start("Explain the logger slowly")
  await working("Explain the logger slowly")
  await onThisMac()
  await listed("Explain the logger slowly").click()
  const stop = task().getByRole("button", { name: "Stop", exact: true })
  await stop.waitFor()
  const turns = () => rig.mac.code.codexFrames().filter(({ direction, frame }) => direction === "in" && frame.method === "turn/start").length
  const had = turns()
  await rig.mac.code.kill("helper")
  await stop.click()
  await ended(id, "stopped")
  await new Promise((done) => setTimeout(done, 3_000))
  assert.equal(turns(), had, "Codex went on with stopped work")
})

const offline = async () => { await goOffline(); await me.page.getByText("Can't reach Remy's servers").waitFor() }
/** What on the page still says that work is going on: marks in the side and on Create, "Thinking", and ways to stop it. */
const going = async () => (await Promise.all([
  me.page.getByRole("img", { name: "Working" }), main().getByText("Thinking"),
  me.page.getByRole("button", { name: "Stop", exact: true }), me.page.locator("button[title^='Stop everything']"),
].map((one) => one.filter({ visible: true }).count()))).reduce((sum, n) => sum + n)
const turnsStarted = () => rig.mac.code.codexFrames().filter(({ direction, frame }) => direction === "in" && frame.method === "turn/start").length

test("Stop in Create ends the work on this Mac while the link is down, and it stays stopped after", async () => {
  const id = await start("Explain the queue slowly")
  await working("Explain the queue slowly")
  await me.page.getByRole("button", { name: /Explain the queue slowly/ }).first().click()
  await offline()
  assert.ok(await going() >= 4, "the page doesn't show the work going on")
  await main().getByRole("button", { name: "Stop", exact: true }).click()
  await me.sees("Stopped “Explain the queue slowly”.")
  await until("the page showing it as stopped", async () => !await going(), 3_000)
  await main().getByText("Stopped", { exact: true }).waitFor({ timeout: 3_000 })
  await new Promise((done) => setTimeout(done, 400))
  await me.shot("create-stopped-link-down")
  await codexStopped()
  const had = turnsStarted()
  await goOnline()
  const { runs } = await ended(id, "stopped")
  assert.equal(runs.length, 1)
  await new Promise((done) => setTimeout(done, 3_000))
  assert.equal((await thread(id)).state, "stopped")
  assert.equal(turnsStarted(), had, "stopped work began again")

  await main().getByRole("textbox").first().fill("Now describe the queue")
  await me.page.keyboard.press("Enter")
  const again = await ended(id, "done")
  assert.deepEqual(again.runs.map(({ state }) => state).sort(), ["done", "stopped"], "the old Stop reached the new work")
})

test("Stop everything ends the work on this Mac while the link is down, and says so", async () => {
  const words = ["Explain the cache slowly", "Explain the index slowly"], ids = []
  for (const one of words) { ids.push(await start(one)); await working(one) }
  await offline()
  assert.ok(await going() >= 4, "the page doesn't show the work going on")
  await me.page.keyboard.press("Meta+.")
  await me.sees("Stopped everything Remy was doing")
  await until("the page showing both as stopped", async () => !await going(), 3_000)
  await me.shot("create-stopped-everything-link-down")
  const had = turnsStarted()
  await goOnline()
  for (const id of ids) assert.equal((await ended(id, "stopped")).runs.length, 1)
  await new Promise((done) => setTimeout(done, 3_000))
  assert.equal(turnsStarted(), had, "stopped work began again")
})

test("after quitting, a new task still reaches this Mac without its page being opened", async () => {
  await rig.restart()
  await me.reopen()
  await until("the Mac being online", () => rig.mac.features)
  const id = await start("Describe the changelog")
  await ended(id, "done")
})

test("nothing in the page broke", () => assert.deepEqual(me.errors, []))
