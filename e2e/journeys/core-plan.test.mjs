import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { after, before, test } from "node:test"
import { person } from "../lib/person.mjs"
import { Runner } from "../lib/runner.mjs"
import { startRig } from "../rig.mjs"

let rig, me, other, runner, project
const until = async (what, look) => { for (let tries = 0; tries < 200; tries++) { const found = await look(); if (found) return found; await new Promise((done) => setTimeout(done, 50)) } assert.fail(what) }
/** The Mac reconnects as one that also takes coding runs. */
const codes = async () => {
  runner ??= new Runner(rig.mac)
  runner.pins = true
  runner.planPairs = true
  rig.mac.runner = runner
  runner.write = (message) => rig.mac.write(message)
  rig.mac.setOnline(false)
  await until("the Mac still online", () => !rig.mac.features)
  rig.mac.setOnline(true)
  await until("the Mac never came online", () => rig.mac.features?.includes("runner.v1"))
  runner.hello()
}
const change = (command) => rig.mac.ask({ type: "core.change", key: randomUUID(), command })
const plans = async () => (await rig.mac.ask({ type: "core.get", query: { op: "open" } })).changes.filter(({ kind }) => kind === "plan").map(({ object }) => object)
const planThreads = async () => (await rig.mac.ask({ type: "core.get", query: { op: "list", kind: "thread", project } })).changes.map(({ object }) => object).filter((one) => one.plan)
const main = (who) => who.page.getByRole("main")
const button = (who, name) => main(who).getByRole("button", { name, exact: true })
/** What a row of the started plan says. */
const row = (who, title) => main(who).getByRole("listitem").filter({ hasText: title })
/** The goal, from the list beside every page of Create. */
const group = (who, name, count) => main(who).getByRole("heading", { name: name + count, exact: true }).or(main(who).getByRole("heading", { name: name + " " + count, exact: true })).waitFor()
const opens = (who) => who.page.getByRole("button", { name: /Launch the new page/ }).first().click()
const tasks = (who) => main(who).getByRole("tab", { name: /^Tasks/ }).click()
const ends = (title, state) => {
  const { run, repo, folder } = runner.started.find((one) => one.title === title)
  runner.report(run, { type: "workspace", id: run, repo }, { type: "state", state, ...(state === "done" && { checkout: { workspace: run, folder, head: "a".repeat(40) } }) })
}

before(async () => {
  rig = await startRig({ core: true })
  await codes()
  const mac = (await rig.mac.ask({ type: "core.get", query: { op: "open" } })).changes.find((one) => one.kind === "runner" && one.object.kind === "mac").object
  project = (await change({ op: "project.create", project: { name: "Northstar", repos: [{ repo: "acme/northstar" }], folders: [{ runner: mac.id, folder: "f1", name: "Northstar" }] } })).made
  me = await person(rig)
  other = await person(rig)
  for (const who of [me, other]) await who.go("Create")
})
after(async () => { await me?.close(); await other?.close(); await rig?.stop() })

test("one goal becomes a plan he changes on one screen and sees on another, and nothing starts yet", async () => {
  const goal = "Launch the new page"
  const reply = await change({ op: "plan.create", project, goal })
  assert.equal(reply.code, "refused")
  assert.equal(rig.model.requests.some(({ body }) => JSON.stringify(body.input).includes(goal)), false)
  const { changes } = await rig.mac.ask({ type: "core.get", query: { op: "list", kind: "runner" } })
  const mac = changes.find(({ object }) => object.codex === "managed").object.id
  const pieces = ["Write the page", "Check the links", "Draw the icon", "Publish the page"].map((title, i) =>
    ({ id: String(i + 1), title, text: title, agent: "remy", runner: mac, after: i === 3 ? ["1", "2"] : [] }))
  await rig.cloud.priorPlan(rig.account, project, goal, pieces)
  await opens(me)
  await opens(other)
  await button(other, "Start 4 tasks").waitFor()
  await main(other).getByText("MacBook Pro does 2 at a time, so some may wait their turn").waitFor()

  const title = main(me).getByRole("listitem", { name: "Draw the icon" }).getByRole("textbox", { name: "Task" })
  await title.fill("Draw two icons")
  await title.press("Enter")
  await main(other).getByRole("listitem", { name: "Draw two icons" }).waitFor()
  assert.equal((await plans()).length, 1)
  assert.deepEqual([(await planThreads()).length, runner.started.length], [0, 0])
})

test("one press starts what he saw once, and the rest waits its turn on both screens", async () => {
  await button(other, "Start 4 tasks").dblclick()
  await main(me).getByText("0 of 4 done").waitFor()
  await tasks(me)
  await group(me, "In progress", 3)
  await row(me, "Publish the page").getByText(/^After /).waitFor()
  assert.deepEqual(runner.started.map((one) => one.title), ["Write the page", "Check the links"])

  await rig.restart()
  await codes()
  await until("the plan never came back", async () => (await plans()).length === 1)
  assert.deepEqual([(await planThreads()).length, runner.started.length], [3, 2], "nothing started again")
  for (const who of [me, other]) { await who.reopen(); await who.go("Create"); await opens(who); await tasks(who) }
})

test("what waits for failed work says so, and starts only on his press", async () => {
  ends("Write the page", "done")
  await group(me, "Done", 1)
  await until("the icons never started", () => runner.started.length === 3)
  ends("Check the links", "failed")
  await row(me, "Publish the page").getByText(/Check the links.* failed/).waitFor()
  await main(other).getByText("1 of 4 done").waitFor()
  await me.shot("core-plan-blocked")
  assert.equal(runner.started.length, 3)
  await row(me, "Publish the page").getByRole("button", { name: "Start anyway" }).click()
  await group(other, "In progress", 2)
  assert.deepEqual(runner.started.map((one) => one.title), ["Write the page", "Check the links", "Draw two icons", "Publish the page"])
  assert.equal(runner.started[3].base, "a".repeat(40))
  assert.deepEqual(runner.started[3].partial, { run: runner.started[0].run, failed: runner.started[1].run })
  assert.equal(runner.started[3].pair, undefined)
  assert.deepEqual([...me.errors, ...other.errors].filter((error) => !/WebSocket|ERR_/.test(error)), [])
})
