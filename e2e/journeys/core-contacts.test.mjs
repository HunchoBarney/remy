import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { after, before, test } from "node:test"
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"

let rig, me
const until = async (what, look) => { for (let tries = 0; tries < 200; tries++) { const found = await look(); if (found) return found; await new Promise((done) => setTimeout(done, 50)) } assert.fail(what) }
const get = (query) => rig.mac.ask({ type: "core.get", query })
const saved = async (name) => (await get({ op: "list", kind: "contact" })).changes.map(({ object }) => object).find((one) => one?.name === name)
/** Another of his devices changes something. */
const elsewhere = async (command) => { const reply = await rig.mac.ask({ type: "core.change", key: randomUUID(), command }); assert.notEqual(reply.type, "error", reply.error) }
const details = () => me.page.getByRole("region", { name: "Contact details" })
const heading = (name) => details().getByRole("heading", { name, exact: true }).waitFor()
const all = () => me.page.getByRole("navigation", { name: "Contact groups" }).getByRole("button", { name: /^All/ })
const card = () => me.page.getByRole("dialog")
const field = (name) => card().getByRole("textbox", { name, exact: true })
const save = async () => { await card().getByRole("button", { name: "Save" }).click(); await card().waitFor({ state: "hidden" }) }
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64")

before(async () => { rig = await startRig({ next: true, connected: ["gmail", "googlecalendar"] }); me = await person(rig, { width: 1263, height: 686, dark: true }); await me.sees("Design review", 20_000) })
after(async () => { await me?.close(); await rig?.stop() })

test("someone he adds is in his home's record, and still there when the app opens again", async () => {
  await me.go("Contacts")
  await me.page.getByRole("button", { name: "New contact" }).click()
  await field("Name").fill("Nadia Osei")
  await field("Job title").fill("Buyer")
  await field("Company").fill("Harbour Books")
  await field("Phone").fill("+1 (415) 555-0199")
  await field("Email").fill("nadia@example.com")
  await card().getByLabel("Birthday month").selectOption({ label: "April" })
  await card().getByLabel("Birthday day").selectOption("02")
  await field("Notes").fill("Orders the picture books.")
  await card().getByLabel("Picture", { exact: true }).setInputFiles({ name: "nadia.png", mimeType: "image/png", buffer: PNG })
  await card().getByRole("button", { name: "Change picture" }).waitFor()
  await save()
  await heading("Nadia Osei")
  const { id, photo, birthday } = await saved("Nadia Osei")
  assert.deepEqual([typeof photo, birthday], ["number", "--04-02"])
  assert.match((await get({ op: "read", kind: "contact", id })).body, /^data:image\/jpeg;base64,/)
  await me.reopen()
  await me.go("Contacts")
  await all().click()
  await me.page.getByRole("option", { name: /^Nadia Osei/ }).click()
  await details().getByText("Buyer, Harbour Books").waitFor()
  await details().getByText("Orders the picture books.").waitFor()
  await details().locator("header img").waitFor()
})

test("a field changed on another device while he edits is kept, and he is shown the one he is about to replace", async () => {
  const { id } = await saved("Nadia Osei")
  await details().getByRole("button", { name: "Edit", exact: true }).click()
  await field("Company").fill("Pier Books")
  await elsewhere({ op: "contact.update", contact: id, set: { notes: "Closed on Mondays.", company: "Harbor Books Ltd" } })
  await card().getByText("Changed on another device: Harbor Books Ltd").waitFor()
  assert.equal(await field("Notes").inputValue(), "Closed on Mondays.")
  await save()
  const { company, notes } = await until("the change never arrived", async () => { const one = await saved("Nadia Osei"); return one.company === "Pier Books" && one })
  assert.deepEqual([company, notes], ["Pier Books", "Closed on Mondays."])
})

test("deleting takes them out of the home, and Undo brings back the same person with the picture", async () => {
  const { id } = await saved("Nadia Osei"), { body } = await get({ op: "read", kind: "contact", id })
  await details().getByRole("button", { name: "Edit", exact: true }).click()
  await card().getByRole("button", { name: "Delete contact" }).click()
  await me.sees("Deleted Nadia Osei")
  assert.equal(await saved("Nadia Osei"), undefined)
  assert.equal(await me.page.getByRole("option", { name: /^Nadia Osei/ }).count(), 0)
  await me.page.getByRole("listitem").filter({ hasText: "Deleted Nadia Osei" }).getByRole("button", { name: "Undo" }).click()
  await heading("Nadia Osei")
  const back = await until("they never came back", () => saved("Nadia Osei"))
  assert.deepEqual([back.id, back.notes, (await get({ op: "read", kind: "contact", id })).body], [id, "Closed on Mondays.", body])
})

test("someone who wrote to him is added with the address they wrote from, and their mail stays with them", async () => {
  await all().click()
  await me.page.getByRole("option", { name: /^Marcus Bell/ }).first().click()
  await details().getByRole("button", { name: "Add to contacts" }).click()
  assert.equal(await field("Email").inputValue(), "marcus@northwindlabs.io")
  await field("Name").fill("Marcus Bell (Northwind)")
  await save()
  await heading("Marcus Bell (Northwind)")
  await details().getByRole("region", { name: "Mail", exact: true }).getByRole("button", { name: /Intro call this week\?/ }).waitFor()
  assert.equal(await me.page.getByRole("option", { name: /^Marcus Bell/ }).count(), 1)
})

test("a saved contact is found by search and when he writes an email", async () => {
  await me.page.getByRole("button", { name: /^Search/ }).first().click()
  await me.page.getByPlaceholder("Search or ask Remy").fill("nadia")
  await me.page.getByRole("option", { name: /Nadia Osei/ }).click()
  await heading("Nadia Osei")
  await details().getByRole("button", { name: "Email", exact: true }).click()
  await card().getByTitle("nadia@example.com", { exact: true }).waitFor()
  assert.deepEqual(me.errors, [])
})
