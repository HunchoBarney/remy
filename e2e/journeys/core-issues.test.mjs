import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { after, before, test } from "node:test"
import { person } from "../lib/person.mjs"
import { Runner } from "../lib/runner.mjs"
import { startRig } from "../rig.mjs"

let rig, me, runner
const until = async (what, look) => { for (let tries = 0; tries < 200; tries++) { const found = await look(); if (found) return found; await new Promise((done) => setTimeout(done, 50)) } assert.fail(what) }
const get = (query) => rig.mac.ask({ type: "core.get", query })
const change = (command) => rig.mac.ask({ type: "core.change", key: randomUUID(), command })
const issues = async () => (await get({ op: "list", kind: "issue" })).changes.map(({ object }) => object)

before(async () => {
  rig = await startRig({ core: true, brainVars: { RUNNERS: "on" } })
  runner = new Runner(rig.mac)
  rig.mac.runner = runner
  runner.write = (message) => rig.mac.write(message)
  rig.mac.setOnline(false)
  await until("the Mac still online", () => !rig.mac.features)
  rig.mac.setOnline(true)
  await until("the Mac never came online", () => rig.mac.features?.includes("runner.v1"))
  runner.hello()
  me = await person(rig)
})
after(async () => { await me?.close(); await rig?.stop() })

test("he writes an issue, hands it over and gets it back ready to look at", async () => {
  await change({ op: "project.create", project: { name: "Notes", prefix: "NOTES", repos: [{ repo: "acme/notes-api" }] } })
  const page = me.page, card = page.getByRole("dialog"), row = (title) => page.getByRole("option", { name: title })
  const make = async (title) => {
    await page.getByRole("button", { name: "New issue" }).click()
    await page.getByRole("textbox", { name: "New issue" }).fill(title)
    await page.keyboard.press("Enter")
    await row(title).waitFor()
    await page.keyboard.press("Escape")
  }
  await me.go("Create")
  await page.getByRole("button", { name: "Issues" }).first().click()
  await make("Empty titles brake the export")

  await row("Empty titles brake the export").click()
  await card.getByRole("button", { name: "Edit title" }).click()
  await card.getByRole("textbox", { name: "Title" }).fill("Empty titles break the export")
  await page.keyboard.press("Enter")
  await card.getByRole("button", { name: "Edit description" }).click()
  await card.getByRole("textbox", { name: "Description" }).fill("Seen on Monday.")

  const [{ id }] = await issues()
  await change({ op: "issue.update", issue: id, set: { body: "Also seen today." } })
  await card.getByText("It now says: “Also seen today.”").waitFor()
  await card.getByRole("button", { name: "Replace it" }).click()
  await until("the description was never replaced", async () => (await get({ op: "read", kind: "issue", id })).body === "Seen on Monday.")
  await card.getByRole("button", { name: "Edit description" }).click()
  await page.keyboard.press("Escape")
  await card.getByRole("textbox", { name: "Description" }).waitFor({ state: "detached" })
  assert.equal(await card.count(), 1, "Escape put the field away, not the issue")
  await card.getByRole("textbox", { name: "Comment" }).fill("Only when the title is spaces.")
  await page.keyboard.press("Enter")
  await card.getByText("Only when the title is spaces.").waitFor()
  await card.getByRole("button", { name: "Close" }).click()

  await row("Empty titles break the export").getByRole("button", { name: "Give it to someone" }).click()
  await page.getByRole("option", { name: /Day planner.*Can’t code/ }).click()
  await me.sees("Day planner can’t write code")
  assert.equal(runner.started.length, 0)
  assert.deepEqual((await issues()).map(({ state, assignee }) => [state, assignee]), [["todo", undefined]])

  await row("Empty titles break the export").click()
  await card.getByRole("button", { name: "Start with Remy" }).click()
  const started = await until("the Mac never got it", () => runner.started.at(-1))
  assert.match(started.context, /Empty titles break the export\nSeen on Monday\.\n\(He wrote the title and description above\.\)\nHe commented:\nOnly when the title is spaces\./)
  runner.report(started.run, { type: "message", text: "Titles that are only spaces are now skipped." }, { type: "state", state: "done" })
  await card.getByText("Ready for you · Titles that are only spaces are now skipped.").waitFor()
  await card.getByRole("button", { name: "Close" }).click()
  await until("the list never showed it in review", async () => /In review\s+1\s+NOTES-1\s+Empty titles break the export/.test(await page.getByRole("main").innerText()))
})

test("an issue made by mistake can be removed, and taken back first", async () => {
  const page = me.page, card = page.getByRole("dialog"), row = page.getByRole("option", { name: "Typed in the wrong place" })
  await page.getByRole("button", { name: "New issue" }).click()
  await page.getByRole("textbox", { name: "New issue" }).fill("Typed in the wrong place")
  await page.keyboard.press("Enter")
  await row.waitFor()
  await page.keyboard.press("Escape")
  const remove = async () => {
    await row.click()
    await card.getByRole("button", { name: "Remove issue" }).click()
    await row.waitFor({ state: "detached" })
  }
  await remove()
  await page.getByRole("button", { name: "Undo" }).click()
  await row.waitFor()
  assert.equal((await issues()).length, 2)
  await remove()
  await until("it was never removed", async () => (await issues()).length === 1)
  assert.equal(await row.count(), 0)
  assert.deepEqual(me.errors, [])
})

test("he gives a to-do a day, sees it in Today and ticks it off", async () => {
  const page = me.page, card = page.getByRole("dialog")
  const made = async () => (await issues()).find(({ title }) => title === "Water all the plants")
  await me.go("Home")
  await page.getByRole("navigation", { name: "Home" }).getByRole("button", { name: /^To-dos/ }).click()
  await page.getByRole("button", { name: "New to-do" }).click()
  await page.getByRole("textbox", { name: "New to-do" }).fill("Water the plants")
  await page.keyboard.press("Enter")
  await page.keyboard.press("Escape")

  await page.getByRole("option", { name: "Water the plants" }).click()
  await card.getByRole("button", { name: "Edit title" }).click()
  await card.getByRole("textbox", { name: "Title" }).fill("Water all the plants")
  await page.keyboard.press("Enter")
  await card.getByRole("button", { name: "Edit description" }).click()
  await card.getByRole("textbox", { name: "Description" }).fill("The fern twice.")
  await page.keyboard.press("ControlOrMeta+Enter")
  await card.getByRole("textbox", { name: "Description" }).waitFor({ state: "detached" })
  await card.getByRole("button", { name: "Add a date" }).click()
  await card.getByLabel("Due date").fill(await page.evaluate(() => new Date().toLocaleDateString("en-CA")))
  await page.keyboard.press("Escape")
  await card.getByLabel("Due date").waitFor({ state: "detached" })
  assert.equal(await card.count(), 1, "Escape put the date fields away, not the to-do")
  await card.getByRole("button", { name: "Add a date" }).press("Enter")
  await card.getByLabel("Due date").fill(await page.evaluate(() => new Date().toLocaleDateString("en-CA")))
  await card.getByRole("region", { name: "Due" }).getByRole("button", { name: "Save" }).click()
  await until("the day was never kept", async () => (await made())?.due)
  const { id } = await made()
  await card.getByRole("button", { name: "Close" }).click()
  await until("the notes were never kept", async () => (await get({ op: "read", kind: "issue", id })).body === "The fern twice.")

  await page.getByRole("navigation", { name: "Home" }).getByRole("button", { name: "Today" }).click()
  const tick = page.getByRole("button", { name: "Complete Water all the plants" })
  await tick.click()
  await until("it was never ticked off", async () => (await made()).state === "done")
  await tick.and(page.locator('[aria-pressed="true"]')).click()
  await until("it was never taken back", async () => (await made()).state === "todo")

  await page.getByRole("button", { name: "Water all the plants, due Today" }).click()
  await card.getByRole("button", { name: /^Change due date/ }).click()
  await card.getByRole("button", { name: "Remove date" }).click()
  await until("the day was never cleared", async () => (await made()).due === undefined)
  await card.getByRole("button", { name: "Remove issue" }).click()
  await until("it was never removed", async () => !(await made()))
  assert.deepEqual(me.errors, [])
})
