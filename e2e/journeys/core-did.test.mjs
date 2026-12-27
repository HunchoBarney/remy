import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { after, before, test } from "node:test"
import { person } from "../lib/person.mjs"
import { Runner } from "../lib/runner.mjs"
import { startRig } from "../rig.mjs"

let rig, me, runner, project, mac
const until = async (what, look) => { for (let tries = 0; tries < 200; tries++) { const found = await look(); if (found) return found; await new Promise((done) => setTimeout(done, 50)) } assert.fail(what) }
const change = async (command) => {
  const reply = await rig.mac.ask({ type: "core.change", key: randomUUID(), command })
  assert.notEqual(reply.type, "error", reply.error)
  return reply
}
/** A coding task begun on another screen, once the computer has it. */
const task = async (text) => {
  const n = runner.started.length
  await change({ op: "thread.create", project, runner: mac, text })
  return until("the computer never got " + text, () => runner.started[n])
}
const report = (run, ...reports) => runner.report(run, ...reports)
const state = (state) => ({ type: "state", state })
const did = () => me.page.getByRole("region", { name: "What Remy did" })
const rows = async (region) => (await region.locator("button[aria-expanded], button:disabled").allInnerTexts()).map((text) => text.replace(/\s+/g, " ").trim())
/** What the home keeps of all this, which never holds what he asked for or what was said. */
const kept = async () => JSON.stringify((await rig.mac.ask({ type: "did.get" })).items)
const home = () => me.page.getByRole("navigation", { name: "Areas" }).getByRole("button", { name: "Home", exact: true }).click()

before(async () => {
  rig = await startRig({ next: true, connected: ["gmail"], brainVars: { RUNNERS: "on" }, keysVars: { RESPONSES_IN_FLIGHT_PER_INSTALL: "64", RESPONSES_PER_MINUTE: "600" } })
  runner = new Runner(rig.mac)
  rig.mac.runner = runner
  runner.write = (message) => rig.mac.write(message)
  rig.mac.setOnline(false)
  await until("the Mac still online", () => !rig.mac.features)
  rig.mac.setOnline(true)
  await until("the Mac never came online", () => rig.mac.features?.includes("runner.v1"))
  runner.hello()
  me = await person(rig, { width: 1440, height: 900 })
  project = (await change({ op: "project.create", project: { name: "Notes app", prefix: "NAPP", repos: [{ repo: "acme/notes-api" }] } })).made
  runner.folders.push({ folder: "notes-api", name: "notes-api", repo: "acme/notes-api" })
  runner.hello()
  mac = await until("no computer", async () => (await rig.mac.ask({ type: "core.get", query: { op: "list", kind: "runner" } })).changes.find(({ object }) => object.kind === "mac")?.object.id)
})
after(async () => { await me?.close(); await rig?.stop() })

test("a bot that waits for his OK needs him, and isn't counted as working", async () => {
  const count = me.page.getByRole("button", { name: /^\d+ (working|queued)$/ })
  const agent = (await change({ op: "agent.create", agent: { name: "Morning list", project, runner: mac, tools: ["code"], instructions: "Say what is due.", ask_always: true } })).made
  await change({ op: "thread.create", agent, text: "What is due today?" })
  await me.go("Bots")
  const row = me.page.getByRole("main").getByRole("button", { name: /What is due today\?/ })
  await row.getByText("Waiting for your OK.").waitFor()
  await row.getByLabel("Needs you").waitFor()
  assert.equal(await count.count(), 0)
  const asked = await until("he was never asked", async () => (await rig.mac.ask({ type: "core.get", query: { op: "list", kind: "request" } })).changes.find(({ object }) => object.state === "open" && object.title.includes("Morning list"))?.object)
  await change({ op: "request.answer", request: asked.id, yes: true })
  await row.getByLabel("Needs you").waitFor({ state: "detached" })
  const approved = await until("approval didn't start the Mac", () => runner.started.find(({ text }) => text === "What is due today?"))
  report(approved.run, state("done"))
  await change({ op: "agent.update", agent, set: { paused: true } })
})

test("an issue he hands over in Code comes back to Home ready for him, and opens from there", async () => {
  const page = me.page, card = page.getByRole("dialog"), title = "Empty titles break the export"
  await me.go("Create")
  await page.getByRole("button", { name: "Issues" }).first().click()
  await page.getByRole("button", { name: "New issue" }).click()
  await page.getByRole("textbox", { name: "New issue" }).fill(title)
  await page.keyboard.press("Enter")
  await page.getByRole("option", { name: title }).waitFor()
  await page.keyboard.press("Escape")
  await page.getByRole("option", { name: title }).click()
  await card.getByRole("button", { name: "Start with Remy" }).click()
  const started = await until("the computer never got it", () => runner.started.find((one) => one.title === title))
  report(started.run, { type: "message", text: "ZEBRA: titles that are only spaces are skipped." }, state("done"))
  await card.getByRole("button", { name: "Close" }).click()

  await home()
  await did().getByRole("button", { name: /Finished “Empty titles break the export”, ready for you/ }).click()
  assert.doesNotMatch(await did().innerText(), /ZEBRA/)
  await did().getByRole("button", { name: "Open issue" }).click()
  await card.getByText(title).first().waitFor()
  await card.getByRole("button", { name: "Close" }).click()
})

test("what happens while Home is open appears there, once each", async () => {
  const page = me.page
  await home()
  await did().waitFor()

  const broken = await task("Rework the importer ZEBRA")
  report(broken.run, { type: "state", state: "failed", reason: "ZEBRA" })
  await did().getByText("Didn't finish what you asked").waitFor()
  assert.equal((await rows(did())).filter((row) => /^Failed ?Didn't finish what you asked Rework the importer ZEBRA$/.test(row)).length, 1)

  const shipped = await task("Add an export button ZEBRA")
  report(shipped.run, { type: "result", key: "pr", result: { kind: "pull_request", title: "Add an export button", url: "https://github.com/acme/notes-api/pull/7", pull_request: { state: "open" } } })
  await did().getByText("Opened a pull request in Notes app").waitFor()
  report(shipped.run, state("done"))
  await did().getByText("Opened a pull request in Notes app").waitFor({ state: "detached" })
  assert.equal((await rows(did())).filter((row) => row.includes("Add an export button")).length, 1)

  const bot = (await change({ op: "agent.create", agent: { name: "Week planner", project, runner: mac, tools: ["code"], instructions: "Plan the day" } })).made
  await change({ op: "thread.create", agent: bot, text: "Plan tomorrow ZEBRA" })
  const plan = await until("the Mac never got the bot task", () => runner.started.find(({ text }) => text === "Plan tomorrow ZEBRA"))
  report(plan.run, state("done"))
  await did().getByText("Week planner finished its run").waitFor()

  const going = await task("Tidy the settings")
  await page.getByRole("main").getByRole("button", { name: /Tidy the settings/ }).first().click()
  await page.getByRole("button", { name: "Stop", exact: true }).click()
  await until("Stop was never sent", () => rig.mac.pageFrames.some(({ to, message }) => to === "mac" && message.command?.op === "run.stop"))
  report(going.run, state("stopped"))
  await home()
  await did().getByText("Stopped work in Notes app").waitFor()
  assert.ok((await rows(did())).includes("Stopped work in Notes app Tidy the settings"))
  assert.doesNotMatch(await kept(), /ZEBRA|Tidy the settings/)
})

test("a reply he approves on Home names who it went to, as he calls them, and keeps nothing it says", async () => {
  await home()
  await change({ op: "thread.create", text: "Reply to Jordan saying ZEBRA we are in" })
  const asked = await until("he was never asked", async () => (await rig.mac.ask({ type: "core.get", query: { op: "list", kind: "request" } })).changes.find(({ object }) => object.state === "open")?.object)
  await me.page.getByRole("main").getByRole("article").filter({ hasText: asked.title }).getByRole("button", { name: asked.yes ?? "Approve", exact: true }).click()
  await did().getByText("Sent a reply to Jordan Lee").waitFor()
  assert.equal(rig.services.outbox.length, 1)
  await change({ op: "contact.create", contact: { name: "Jordan from climbing", emails: [{ value: "jordan.lee@gmail.com" }], phones: [] } })
  await did().getByText("Sent a reply to Jordan from climbing").click()
  await did().getByText("jordan.lee@gmail.com", { exact: true }).waitFor()
  assert.doesNotMatch(await kept(), /ZEBRA|we are in|Jordan from climbing/)
})

test("what was done while the window was away is on top when he is back", async () => {
  const look = (visible) => me.page.evaluate((visible) => window.dispatchEvent(new CustomEvent("remy:window", { detail: { key: visible, visible } })), visible)
  const since = me.page.getByRole("region", { name: "Since you last looked" })
  await home()
  await look(true)
  assert.equal(await since.count(), 0)
  await did().getByText("Drafted a reply to Dana Wu").waitFor()
  const fix = await task("Fix the sidebar ZEBRA")
  await look(false)
  report(fix.run, state("done"))
  await until("the Brain never ended it", async () => (await rig.mac.ask({ type: "did.get" })).items?.filter(({ text }) => text === "Finished what you asked").length === 2)
  await look(true)
  await since.getByText("Finished what you asked").waitFor()
  assert.equal((await rows(since)).length, 1)
  assert.deepEqual(await rows(since), ["Finished what you asked Fix the sidebar ZEBRA"])
  assert.equal((await rows(did())).filter((row) => row.includes("Fix the sidebar")).length, 0)
  assert.deepEqual(me.errors, [])
})
