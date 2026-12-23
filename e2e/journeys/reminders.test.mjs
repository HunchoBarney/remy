import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { after, before, test } from "node:test"
import { setClock } from "../lib/clock.mjs"
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"

// Late morning, so five o'clock is still to come.
setClock()

let rig, me
const until = async (what, look) => { for (let tries = 0; tries < 200; tries++) { const found = await look(); if (found) return found; await new Promise((done) => setTimeout(done, 50)) } assert.fail(what) }
const change = (command) => rig.mac.ask({ type: "core.change", key: randomUUID(), command })
const issue = async (title) => (await rig.mac.ask({ type: "core.get", query: { op: "list", kind: "issue" } })).changes.map(({ object }) => object).find((one) => one.title === title)
const online = () => until("the Mac never came online", () => rig.mac.features?.includes("core.reminders.v1"))
const told = (title) => rig.mac.notices.filter(({ text }) => text === title).length
const due = (title) => me.page.getByRole("list", { name: "Reminders" }).getByText(title, { exact: true })
/** He is told of `title` in two seconds, set on another device. */
const soon = async (title) => { const { id } = await issue(title); await change({ op: "issue.remind", issue: id, at: Date.now() + 2_000 }); return id }

before(async () => {
  rig = await startRig({ core: true })
  await online()
  me = await person(rig)
  me.page.setDefaultTimeout(10_000)
})
after(async () => { await me?.close(); await rig?.stop() })

test("“remind me at 5” makes a to-do that is told at 5 PM his time", async () => {
  assert.match((await me.ask("Remind me at 5 to call mom")).text, /^I'll remind him Tue 5 pm: Call mom/)
  assert.equal((await issue("Call mom")).remind_at, Date.parse("2026-12-23T01:00:00Z"))
  await me.go("Tasks")
  await me.page.getByRole("img", { name: /^Reminder .*5:00/ }).waitFor()
  assert.equal(told("Call mom"), 0)
})

test("he moves it by hand on its card", async () => {
  const { page } = me
  await page.getByRole("option", { name: "Call mom" }).click()
  const card = page.getByRole("dialog")
  await card.getByRole("button", { name: /^Change reminder/ }).click()
  await card.getByLabel("Reminder time").fill("18:30")
  await card.getByRole("button", { name: "Save" }).click()
  await until("the reminder never moved", async () => (await issue("Call mom")).remind_at === Date.parse("2026-12-23T02:30:00Z"))
  await card.getByRole("button", { name: "Change reminder, Today, 6:30 PM" }).waitFor()
  await page.keyboard.press("Escape")
  await card.waitFor({ state: "detached" })
})

test("at its time he is told once and it is on Home, and a snooze tells him again later", async () => {
  await me.go("Home")
  const id = await soon("Call mom")
  await due("Call mom").waitFor()
  await until("he was never told", () => told("Call mom") === 1)
  await me.page.getByRole("button", { name: "Snooze Call mom" }).click()
  await me.page.getByRole("option", { name: /^In 10 minutes/ }).click()
  await due("Call mom").waitFor({ state: "detached" })
  const { remind_at } = await until("the snooze never arrived", async () => { const one = await issue("Call mom"); return one.remind_at > Date.now() && one })
  assert.ok(Math.abs(remind_at - Date.now() - 600_000) < 15_000)
  await change({ op: "issue.remind", issue: id, at: Date.now() + 1_000, was: remind_at })
  await until("he was never told again", () => told("Call mom") === 2)
  await due("Call mom").waitFor()
})

test("Done on Home ends it everywhere", async () => {
  await me.page.getByRole("button", { name: "Done: Call mom" }).click()
  await due("Call mom").waitFor({ state: "detached" })
  await until("it was never done", async () => (await issue("Call mom")).state === "done")
  await until("the Mac still has it", () => rig.mac.reminders.length === 0)
})

test("he is told while Remy can't be reached, and not again when it's back or after a restart", async () => {
  await change({ op: "issue.create", issue: { title: "Take the bread out" } })
  await soon("Take the bread out")
  await me.page.getByRole("img", { name: /^Reminder/ }).waitFor()
  rig.mac.setOnline(false)
  await until("he wasn't told offline", () => told("Take the bread out") === 1)
  await due("Take the bread out").waitFor()
  const lists = () => rig.mac.frames.filter(({ message }) => message.type === "core.alerts").length, before = lists()
  rig.mac.setOnline(true)
  await until("no list came after it was back", () => lists() > before)
  assert.equal(told("Take the bread out"), 1)
  await rig.restart()
  await online()
  await until("the Mac never heard of it again", () => rig.mac.reminders?.length === 1)
  assert.equal(told("Take the bread out"), 0)
  await me.reopen()
  await me.go("Home")
  await due("Take the bread out").waitFor()
})
