import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { after, before, test } from "node:test"
import { ahead } from "../lib/life.mjs"
import { person } from "../lib/person.mjs"
import { Runner } from "../lib/runner.mjs"
import { startRig } from "../rig.mjs"

let rig, me, runner
const until = async (what, look) => { for (let tries = 0; tries < 200; tries++) { const found = await look(); if (found) return found; await new Promise((done) => setTimeout(done, 50)) } assert.fail(what) }
const change = async (command) => {
  const reply = await rig.mac.ask({ type: "core.change", key: randomUUID(), command })
  assert.notEqual(reply.type, "error", reply.error)
  return reply
}
const get = (query) => rig.mac.ask({ type: "core.get", query })
const codes = async () => {
  runner ??= new Runner(rig.mac)
  rig.mac.runner = runner
  runner.write = (message) => rig.mac.write(message)
  rig.mac.setOnline(false)
  await until("the Mac still online", () => !rig.mac.features)
  rig.mac.setOnline(true)
  await until("the Mac never came online", () => rig.mac.features?.includes("runner.v1"))
  runner.hello()
}
const snoozes = () => rig.mac.pageFrames.filter(({ to, message }) => to === "mac" && message.type === "feed.act" && message.action === "snooze").length

before(async () => {
  rig = await startRig({ next: true, connected: ["gmail", "googlecalendar", "linear"], brainVars: { RUNNERS: "on" }, keysVars: { RESPONSES_IN_FLIGHT_PER_INSTALL: "64", RESPONSES_PER_MINUTE: "600" } })
  await codes()
  me = await person(rig)
  await me.sees("Design review", 30_000)
})
after(async () => { await me?.close(); await rig?.stop() })

test("a Coming up row opens in place, with no card over the window behind it", async () => {
  await me.go("Home")
  const coming = me.page.getByRole("region", { name: "Coming up" })
  await coming.waitFor({ timeout: 30_000 })
  const row = coming.getByRole("button", { name: /Pay PG&E bill/ }).first()
  await row.click()
  await coming.getByText("Add to to-dos").first().waitFor()
  assert.equal(await me.page.getByRole("dialog").count(), 0)
  assert.equal(await row.getAttribute("aria-expanded"), "true")
  const card = coming.locator("[data-press-row]").filter({ hasText: "Add to to-dos" }).first()
  await card.getByText(`Pay PG&E bill, due ${ahead(14, { weekday: "short", month: "short" })}`).first().click()
  assert.equal(await me.page.getByRole("dialog").count(), 0)
})

test("snoozing from a card gives a toast with Undo, and Undo brings the row back without telling the brain", async () => {
  await me.go("Home")
  await me.page.getByRole("button", { name: /^Needs you/ }).first().click()
  await me.page.locator("[data-item]").first().waitFor()
  const card = () => me.page.locator("[data-item]").filter({ hasText: "Dana Wu" }).first()
  await card().locator("[data-morph]").click()
  await me.page.getByRole("dialog").getByRole("button", { name: /^More/ }).click()
  await me.page.getByRole("menuitem", { name: "Snooze until tomorrow" }).click()
  await me.page.getByText("Snoozed until tomorrow 9 AM").last().waitFor()
  await me.page.getByRole("button", { name: "Undo" }).first().waitFor()
  await me.page.getByRole("dialog").waitFor({ state: "detached", timeout: 5_000 })
  await card().waitFor({ state: "detached" })
  await me.page.getByRole("button", { name: "Undo" }).first().click()
  await card().waitFor()
  await new Promise((done) => setTimeout(done, 500))
  assert.equal(snoozes(), 0)
})

test("a snooze left alone is sent after the Undo window", async () => {
  const card = () => me.page.locator("[data-item]").filter({ hasText: "Dana Wu" }).first()
  await card().locator("[data-morph]").click()
  await me.page.getByRole("dialog").getByRole("button", { name: /^More/ }).click()
  await me.page.getByRole("menuitem", { name: "Snooze until tomorrow" }).click()
  await me.page.getByText("Snoozed until tomorrow 9 AM").last().waitFor()
  await card().waitFor({ state: "detached" })
  await until("the snooze never reached the brain", () => snoozes() === 1)
  await new Promise((done) => setTimeout(done, 500))
  assert.equal(await card().count(), 0)
})

test("an answered coding question shows his answer, and a finished task's pull request shows its number, state and size", async () => {
  const mac = await until("no computer", async () => (await get({ op: "open" })).changes.find((one) => one.kind === "runner" && one.object.id !== "brain")?.object.id)
  const title = "Make empty notes return a helpful error"
  const project = await until("no open folder", async () => (await get({ op: "open" })).changes.find((one) => one.kind === "project" && one.object.folders.some((f) => f.runner === mac))?.object.id)
  const { made: id } = await change({ op: "thread.create", project, runner: mac, text: title })
  const started = await until("the computer never got it", () => runner.started.find((one) => one.thread === id))
  runner.report(started.run, { type: "request", key: "q1", kind: "question", title: "Which should an empty note return?", questions: [{ id: "q", text: "Which should an empty note return?", options: ["Return an error", "Return an empty string"] }] })
  const asked = await until("he was never asked", async () => (await get({ op: "list", kind: "request", thread: id })).changes.find(({ object }) => object.state === "open")?.object)
  await change({ op: "request.answer", request: asked.id, answers: { q: ["Return an error"] } })
  runner.report(started.run,
    { type: "result", key: "diff", result: { kind: "diff", title: "Changes", stats: { files: 2, added: 17, removed: 2 } } },
    { type: "result", key: "pr", result: { kind: "pull_request", title: "Return an error for empty notes", url: "https://github.com/acme/notes-api/pull/12", pull_request: { state: "open", checks: "passing" } } },
    { type: "state", state: "done" })
  await until("the thread never finished", async () => (await get({ op: "read", kind: "thread", id })).changes.find((one) => one.kind === "thread").object.state === "done")
  await me.go("Create")
  await me.page.getByRole("button", { name: new RegExp(title) }).first().click()
  const log = me.page.getByRole("log", { name: "Conversation" })
  await log.getByText("You answered: Which should an empty note return? — Return an error").waitFor({ timeout: 15_000 })
  await log.getByText("Return an error for empty notes").waitFor()
  const text = await log.innerText()
  assert.match(text, /#12/)
  assert.match(text, /Open/)
  assert.match(text, /2 files/)
  assert.match(text, /\+17/)
  assert.match(text, /−2/)
  assert.equal(await log.locator('a[href="https://github.com/acme/notes-api/pull/12"]').count(), 1)
})
