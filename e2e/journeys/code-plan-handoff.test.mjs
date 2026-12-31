import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { isAbsolute, join, relative } from "node:path"
import { test } from "node:test"
import { assertion, checkFile, command, instructions } from "../code/fake-codex/plan-handoff.mjs"
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"

const repo = "rig-person/plan-handoff"
const goal = "Check both edits in the checkout that gets handed off"
const titles = instructions.map((words) => words.split("\n")[0])
const git = (cwd, ...args) => execFileSync("git", args, {
  cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  env: { PATH: process.env.PATH, HOME: cwd, LC_ALL: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" },
}).trim()
const head = (cwd) => git(cwd, "rev-parse", "HEAD")
const clean = (cwd) => assert.equal(git(cwd, "status", "--porcelain"), "")
const evidence = (revision, values, exit) => "revision=" + revision + "\nvalues=" + values + "\nexit=" + exit

async function until(label, look, limit = 30_000) {
  for (const start = Date.now(); Date.now() - start < limit; await new Promise((done) => setTimeout(done, 50))) {
    const value = await look()
    if (value) return value
  }
  assert.fail(label + " did not happen")
}

function rejects(t, label, cwd, values) {
  clean(cwd)
  const revision = head(cwd)
  assert.equal(readFileSync(join(cwd, checkFile), "utf8"), assertion)
  const result = spawnSync("/bin/sh", ["-c", command], {
    cwd, encoding: "utf8", env: { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  })
  assert.ifError(result.error)
  assert.equal(result.status, 1)
  assert.equal(result.stdout.trim(), evidence(revision, values, 1))
  assert.equal(result.stderr.trim(), "requires both fixes")
  assert.equal(head(cwd), revision)
  clean(cwd)
  t.diagnostic(JSON.stringify({ label, command, revision, output: result.stdout.trim(), stderr: result.stderr.trim(), exit: result.status }))
  return revision
}

test("Create tests the actual two-builder checkout using the project's configured command", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "remy-plan-handoff-"))
  const folder = join(dir, "plan-handoff")
  let rig, me
  t.after(async () => {
    await me?.close()
    await rig?.stop()
    rmSync(dir, { recursive: true, force: true })
  })
  mkdirSync(join(folder, "src"), { recursive: true })
  git(folder, "init", "-q", "-b", "main")
  git(folder, "config", "user.name", "Rig Person")
  git(folder, "config", "user.email", "person@example.invalid")
  git(folder, "config", "commit.gpgSign", "false")
  git(folder, "config", "protocol.https.allow", "never")
  git(folder, "remote", "add", "origin", "https://github.com/" + repo + ".git")
  writeFileSync(join(folder, "src/a.txt"), "0")
  writeFileSync(join(folder, "src/b.txt"), "0")
  writeFileSync(join(folder, checkFile), assertion)
  git(folder, "add", "--", "src/a.txt", "src/b.txt", checkFile)
  git(folder, "commit", "-qm", "Require both edits")
  const base = rejects(t, "base", folder, "00")

  rig = await startRig({ dir: join(dir, "rig"), core: true, code: { folder, signedIn: true, harness: true } })
  const get = (query) => rig.mac.ask({ type: "core.get", query })
  const all = async (kind) => (await get({ op: "list", kind })).changes.filter((one) => one.kind === kind).map((one) => one.object)
  const plan = async () => (await all("plan")).find((one) => one.goal === goal)
  me = await person(rig, { width: 1263, height: 686, dark: true })
  const { page } = me
  const main = page.getByRole("main")
  const button = (name) => page.getByRole("button", { name, exact: true })
  const field = (name) => main.getByRole("textbox", { name, exact: true })
  await me.go("Create")
  await button("On this Mac").click()
  await page.getByRole("button", { name: /^Choose (folder|project)/ }).first().click()
  const choose = button("Choose folder…")
  if (await choose.isVisible()) await choose.click()
  const mac = await until("eligible managed Mac with the real pair capability and the opened folder", async () =>
    (await all("runner")).find((one) => one.online && one.kind === "mac" && one.codex === "managed" && one.pins &&
      one.folders?.some((entry) => entry.repo === repo)))
  assert.equal(mac.plan_pairs, true, "the real adapter did not advertise plan pairs")
  await me.go("Create")
  await button("Plan a team").click()
  await field("Goal").fill(goal)
  await field("First task").fill(titles[0])
  await button("Save draft").click()
  await button("Start 1 task").waitFor()
  const saved = async (edit) => {
    const before = await plan()
    const at = rig.mac.pageFrames.length
    await edit()
    const frames = () => rig.mac.pageFrames.slice(at)
    const sent = await until("Create sending plan.update", () => frames().find(({ to, message }) =>
      to === "mac" && message.command?.op === "plan.update")?.message)
    assert.equal(sent.command.expect, before.revision)
    const reply = await until("Create hearing the save acknowledgment", () => frames().find(({ to, message }) =>
      to === "page" && message.id === sent.id)?.message)
    assert.equal(reply.type, "core", reply.code)
    assert.equal((await plan()).revision, reply.revision)
  }
  const add = field("Add a task")
  for (const title of titles.slice(1)) {
    await add.click()
    await add.fill(title)
    await saved(() => button("Add this task").click())
    assert.ok((await plan()).pieces.some((one) => one.title === title), title + " was not saved")
    await until("the prior add clearing from Create", async () => !(await add.inputValue()))
  }
  const task = (title) => main.getByRole("listitem", { name: title, exact: true })
  for (const [i, text] of instructions.entries()) {
    const words = task(titles[i]).getByRole("textbox", { name: /is asked/ })
    await words.fill(text)
    await saved(() => words.press("Tab"))
    assert.equal((await plan()).pieces[i].text, text)
  }
  for (const [i, title] of titles.slice(0, 2).entries()) {
    await task(titles[2]).getByRole("button", { name: /^Waits for/ }).click()
    await saved(() => page.getByRole("menuitemcheckbox", { name: title, exact: true }).click())
    assert.equal((await plan()).pieces[2].after.length, i + 1)
    await page.keyboard.press("Escape")
    await page.getByRole("menu").waitFor({ state: "detached" })
  }

  const reviewed = await plan()
  assert.deepEqual(reviewed.pieces.map(({ text, runner }) => [text, runner]), instructions.map((text) => [text, mac.id]))
  assert.deepEqual(reviewed.pieces[2].after, reviewed.pieces.slice(0, 2).map(({ id }) => id))
  assert.equal((await all("thread")).some((one) => one.plan === reviewed.id), false)
  const turns = () => rig.mac.code.codexFrames().filter(({ direction, frame }) => direction === "in" && frame?.method === "turn/start")
  assert.equal(turns().length, 0)
  await task(titles[2]).getByRole("button", { name: "Waits for " + titles.slice(0, 2).join(", ") }).waitFor()
  await button("Start 3 tasks").click()
  const started = await until("the reviewed plan.start frame", () => rig.mac.pageFrames.find(({ to, message }) =>
    to === "mac" && message.command?.op === "plan.start" && message.command.plan === reviewed.id)?.message.command)
  assert.equal(started.expect, reviewed.revision)
  t.diagnostic(JSON.stringify({ plan: reviewed.id, reviewedRevision: reviewed.revision, startRevision: started.expect }))

  const completed = await until("the tester reaching a terminal state", async () => {
    const current = await plan()
    return ["done", "failed", "blocked", "stopped"].includes(current?.pieces[2].state) && current
  }, 90_000).catch(async (error) => {
    const pieces = (await plan())?.pieces.map(({ title, state, reason }) => ({ title, state, reason }))
    t.diagnostic(JSON.stringify({ pieces, turns: turns().length }))
    throw error
  })
  assert.equal(completed.pieces[2].state, "done", completed.pieces[2].reason)
  assert.equal(completed.state, "done")
  assert.deepEqual(completed.pieces.map(({ id, text, after }) => ({ id, text, after })), reviewed.pieces.map(({ id, text, after }) => ({ id, text, after })))

  const runs = await all("run")
  const replies = completed.pieces.map((piece) => runs.find((run) => run.id === piece.finished && run.thread === piece.thread))
  assert.equal(replies.filter(Boolean).length, 3)
  assert.ok(replies.every((run) => run.state === "done" && run.runner === mac.id))
  const copy = (words) => {
    const matching = turns().filter(({ frame }) => frame.params.input.some(({ text }) => text?.split("\n").includes(words.split("\n")[1])))
    assert.equal(matching.length, 1, "expected one real turn for " + words.split("\n")[0])
    const path = realpathSync(matching[0].frame.params.cwd)
    const sub = relative(realpathSync(rig.mac.code.paths.worktrees), path)
    assert.ok(sub && !isAbsolute(sub) && !sub.startsWith(".."), "turn did not use a task worktree")
    return path
  }
  const copies = instructions.map(copy)
  assert.equal(new Set(copies).size, 3)
  const revisions = [rejects(t, "left only", copies[0], "10"), rejects(t, "right only", copies[1], "01")]
  const pair = revisions.map((revision, i) => ({ head: revision, run: replies[i].id }))
  assert.deepEqual(replies.slice(0, 2).map(({ checkout }) => checkout.head), revisions)
  assert.ok(copies.slice(0, 2).every((path) => git(path, "rev-parse", "HEAD^") === base))
  const [, , tester] = completed.pieces
  const orders = (message) => message.type === "runner.command" ? [message.command] : message.type === "runner.ready" ? message.commands : []
  const matches = (one) => one.op === "start" && one.run === tester.finished
  const dispatched = rig.mac.frames.findIndex(({ to, message }) => to === "mac" && orders(message).some(matches))
  assert.ok(dispatched >= 0, "the real adapter never received the tester's start order")
  const frame = orders(rig.mac.frames[dispatched].message).find(matches)
  for (const { run, head: revision } of pair) {
    assert.ok(rig.mac.frames.slice(0, dispatched).some(({ to, message }) => to === "brain" && message.type === "runner.report" &&
      message.run === run && message.reports.some((report) => report.type === "state" && report.state === "done" && report.checkout?.head === revision)),
    "the tester started before a frozen builder report reached the Brain")
  }
  assert.equal(frame.thread, tester.thread)
  assert.equal(frame.project.id, reviewed.project)
  assert.equal(frame.pinned, true)
  assert.deepEqual(frame.pair, pair)
  const { changes, events } = await get({ op: "read", kind: "thread", id: tester.thread })
  const thread = changes.find((one) => one.kind === "thread" && one.object.id === tester.thread).object
  const path = copies[2], revision = head(path)
  const parents = git(path, "show", "-s", "--format=%P").split(" ")
  const tree = git(path, "rev-parse", "HEAD^{tree}")
  assert.equal(thread.plan, reviewed.id)
  assert.equal(thread.workspace.base, revision)
  assert.deepEqual(parents, revisions)
  assert.ok(events.some(({ body }) => body.type === "step" && body.title.includes(revision) && parents.every((parent) => body.title.includes(parent))))
  assert.equal(readFileSync(join(path, checkFile), "utf8"), assertion)
  clean(path)

  t.diagnostic(JSON.stringify({ label: "tester checkout", plan: reviewed.id, reviewedRevision: reviewed.revision,
    tester: tester.thread, run: tester.finished, worktree: relative(realpathSync(rig.mac.code.paths.worktrees), path),
    revision, parents, tree, clean: true }))

  await main.getByRole("tab", { name: /^Tasks\b/ }).click()
  await main.getByRole("tabpanel").getByRole("button").filter({ has: page.getByText(titles[2], { exact: true }) }).click()
  await main.locator('button[data-pane="Tests"]').click()
  const setup = button("Set up tests"), run = button("Test everything")
  await setup.or(run).first().waitFor()
  if (!await setup.isVisible()) await run.click()
  await setup.click()
  const dialog = page.getByRole("dialog")
  await dialog.getByRole("textbox", { name: "Test", exact: true }).fill(command)
  await dialog.getByRole("button", { name: "Save commands" }).click()
  await dialog.waitFor({ state: "hidden" })
  await run.click()
  const status = main.getByRole("status").filter({ hasText: "Tests passed" })
  await status.waitFor()
  assert.match(await status.innerText(), /Everything/)
  await main.getByText(command, { exact: true }).waitFor()
  const output = (await main.getByLabel("Test output").innerText()).trim()
  assert.ok(output.includes(evidence(revision, "11", 0)), output)
  assert.equal(head(path), revision)
  assert.equal(git(path, "rev-parse", "HEAD^{tree}"), tree)
  clean(path)
  assert.equal(head(folder), base)
  clean(folder)
  assert.deepEqual(me.errors, [])
  t.diagnostic(JSON.stringify({ label: "configured test", plan: reviewed.id, reviewedRevision: reviewed.revision, tester: tester.thread,
    run: tester.finished, command, revision, parents, tree, uiStatus: await status.innerText(), output, exit: 0 }))
})
