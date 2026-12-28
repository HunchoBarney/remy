import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { after, before, test } from "node:test"
import { person } from "../lib/person.mjs"
import { Runner } from "../lib/runner.mjs"
import { startRig } from "../rig.mjs"

let rig, me, runner, mac
const LONG = "Everything about the Harbour Books shop, " + "from the picture-book order to who opens on Sundays ".repeat(3).trim()
const until = async (what, look) => { for (let tries = 0; tries < 240; tries++) { const found = await look(); if (found) return found; await new Promise((done) => setTimeout(done, 50)) } assert.fail(what) }
const get = (query) => rig.mac.ask({ type: "core.get", query })
const all = async (kind) => (await get({ op: "list", kind, limit: 200 })).changes.map(({ object }) => object).filter(Boolean)
const one = async (kind, id) => (await all(kind)).find((it) => it.id === id)
/** Another of his devices changes something. */
const elsewhere = async (command) => { const reply = await rig.mac.ask({ type: "core.change", key: randomUUID(), command }); assert.notEqual(reply.type, "error", reply.error); return reply.made }
const rested = (id) => until("the chat never came to rest", async () => { const it = await one("thread", id); return it && !it.active && it })

const button = (name) => me.page.getByRole("button", { name, exact: true })
const item = (name) => me.page.getByRole("menuitem", { name, exact: true })
const area = (name) => me.page.getByRole("navigation", { name: "Areas" }).getByRole("button", { name, exact: true }).click()
const heading = (name) => me.page.getByRole("heading", { name, exact: true })
const chat = async (title) => { await area("Home"); await me.page.getByRole("navigation", { name: "Home" }).getByRole("button", { name: title }).first().click(); await button("Chat options").waitFor() }
/** A project in Create's sidebar, with its goals. */
const group = (name) => me.page.getByRole("navigation", { name: "Create" }).getByRole("region", { name, exact: true })
const project = async (name) => { await area("Create"); await group(name).getByRole("button", { name: "Project options" }).waitFor() }
const goal = async (name, title) => { await area("Create"); await group(name).getByRole("button", { name: title }).first().click(); await button("Goal options").waitFor() }
/** Picks the last thing in a menu with the keyboard alone. */
const pick = async (menu, name, from = button(menu)) => {
  const on = (it) => until(`the keyboard never reached ${it}`, () => item(it).evaluate((el) => el === document.activeElement))
  await from.focus()
  await me.page.keyboard.press("Enter")
  await on("Rename")
  await me.page.keyboard.press("End")
  await on(name)
  await me.page.keyboard.press("Enter")
}
const search = async (text) => { await me.page.keyboard.press("Meta+k"); await me.page.getByPlaceholder("Search or ask Remy").fill(text); await me.page.locator("[cmdk-item][data-selected=true]").waitFor() }

before(async () => {
  rig = await startRig({ next: true, connected: ["gmail", "googlecalendar"], brainVars: { RUNNERS: "on" } })
  runner = new Runner(rig.mac)
  rig.mac.runner = runner
  runner.write = (message) => rig.mac.write(message)
  const take = runner.take.bind(runner)
  runner.take = (command) => { take(command); if (command.op === "stop") setTimeout(() => runner.report(command.run, { type: "state", state: "stopped" }), 300) }
  rig.mac.setOnline(false)
  await until("the Mac still online", () => !rig.mac.features)
  rig.mac.setOnline(true)
  await until("the Mac never came online", () => rig.mac.features?.includes("runner.v1"))
  runner.hello()
  mac = await until("the Mac never joined", async () => (await get({ op: "open" })).changes.find((it) => it.kind === "runner" && it.object.id !== "brain")?.object.id)
  me = await person(rig, { width: 1263, height: 686, dark: true })
  await me.sees("Design review", 20_000)
})
after(async () => { await me?.close(); await rig?.stop() })

test("he renames a chat with the keyboard alone, and the name is there when the app opens again", async () => {
  const id = await elsewhere({ op: "thread.create", text: "Which shelves are left?" })
  await rested(id)
  await chat("Which shelves are left?")
  await button("Chat options").focus()
  await me.page.keyboard.press("Enter")
  await item("Rename").waitFor()
  await me.page.keyboard.press("Enter")
  await me.page.getByRole("textbox", { name: "Name" }).waitFor()
  await me.page.keyboard.type(LONG)
  await me.page.keyboard.press("Enter")
  await heading(LONG).waitFor()
  assert.equal((await until("the name never arrived", async () => { const it = await one("thread", id); return it.title === LONG && it })).title, LONG)
  await me.reopen()
  await chat(LONG)
  const box = await button("Chat options").boundingBox()
  assert.ok(box.x + box.width < 1263, "a long name leaves its menu in the window")
})

test("a name given on another device is shown before his replaces it", async () => {
  const id = (await all("thread")).find(({ title }) => title === LONG).id
  await button("Chat options").click()
  await item("Rename").click()
  await me.page.getByRole("textbox", { name: "Name" }).fill("Shelves")
  await elsewhere({ op: "thread.update", thread: id, set: { title: "Shelf list" } })
  await me.page.getByText("Changed on another device: Shelf list").waitFor()
  assert.equal((await one("thread", id)).title, "Shelf list")
  await button("Replace it").click()
  await heading("Shelves").waitFor()
  await until("his name never arrived", async () => (await one("thread", id)).title === "Shelves")
})

test("a deleted chat goes at once, comes back on Undo, and is deleted once that is over", async () => {
  const id = (await all("thread")).find(({ title }) => title === "Shelves").id
  await button("Chat options").click()
  await item("Delete").click()
  await me.page.getByText("Deleting “Shelves”").waitFor()
  assert.equal(await heading("Shelves").count(), 0)
  assert.ok(await one("thread", id))
  await button("Undo").click()
  await heading("Shelves").waitFor()
  await me.page.waitForTimeout(6_500)
  assert.ok(await one("thread", id), "taken back, it stays")
  await pick("Chat options", "Delete")
  await me.page.getByText("Deleting “Shelves”").waitFor()
  await me.page.keyboard.press("Meta+z")
  await heading("Shelves").waitFor()
  await pick("Chat options", "Delete")
  await until("it was never deleted", async () => !(await one("thread", id)))
  const frame = await until("Home never kept its frame", () => me.page.evaluate(() => localStorage.getItem("remy.home.frame")))
  assert.doesNotMatch(frame, /Shel|Harbour|Undo/, "what the next opening shows first names nothing")
  await me.reopen()
  await area("Home")
  await button("New chat").first().waitFor()
  assert.equal(await me.page.getByText("Shelves", { exact: true }).count(), 0)
})

test("nothing can be renamed or deleted offline, and a chat he was deleting comes back", async () => {
  const id = await elsewhere({ op: "thread.create", text: "Who opens on Sunday?" })
  await rested(id)
  await chat("Who opens on Sunday?")
  await button("Chat options").click()
  await item("Delete").click()
  await me.page.getByText("Deleting “Who opens on Sunday?”").waitFor()
  rig.mac.setOnline(false)
  await me.page.getByText(/Nothing was sent|offline/i).first().waitFor()
  await until("the chat never came back", async () => await me.page.getByRole("navigation", { name: "Home" }).getByRole("button", { name: "Who opens on Sunday?" }).count())
  await chat("Who opens on Sunday?")
  await button("Chat options").click()
  for (const name of ["Rename", "Delete"]) assert.equal(await item(name).getAttribute("aria-disabled"), "true")
  await me.page.keyboard.press("Escape")
  rig.mac.setOnline(true)
  await until("the Mac never came back", () => rig.mac.features?.includes("runner.v1"))
  runner.hello()
  assert.ok(await one("thread", id))
})

test("he renames a goal in Create with the keyboard, and deletes it once the work he stops has ended", async () => {
  const id = await elsewhere({ op: "project.create", project: { name: "Reading room", prefix: "READ", repos: [{ repo: "acme/room" }] } })
  runner.folders.push({ folder: "room", name: "Reading room", repo: "acme/room" })
  runner.hello()
  await until("Reading room never opened", async () => (await all("project")).find((p) => p.id === id)?.folders.some((f) => f.folder === "room"))
  const thread = await elsewhere({ op: "thread.create", project: id, runner: mac, text: "Paint the reading corner" })
  const kept = await elsewhere({ op: "thread.create", project: id, runner: mac, text: "Oil the hinges" })
  await until("the work never started", () => runner.started.find((run) => run.thread === thread))
  await goal("Reading room", /Paint the reading corner/)
  await button("Goal options").focus()
  await me.page.keyboard.press("Enter")
  await item("Rename").waitFor()
  await me.page.keyboard.press("Enter")
  await me.page.getByRole("textbox", { name: "Name" }).waitFor()
  await me.page.keyboard.type("Reading corner")
  await me.page.keyboard.press("Enter")
  await heading("Reading corner").waitFor()
  await group("Reading room").getByRole("button", { name: /Reading corner/ }).waitFor()
  await pick("Goal options", "Stop and delete…")
  await me.page.getByRole("alertdialog").getByRole("button", { name: "Stop and delete" }).click()
  await me.page.getByText("Deleting “Reading corner”").waitFor()
  assert.equal(await group("Reading room").getByRole("button", { name: /Reading corner/ }).count(), 0)
  await until("it was never deleted", async () => !(await one("thread", thread)))
  assert.ok(await one("thread", kept))
})

test("a goal stays, and says so, when the link goes while its work is being stopped", async () => {
  const thread = (await all("thread")).find(({ title }) => title === "Oil the hinges").id
  await goal("Reading room", /Oil the hinges/)
  const take = runner.take
  runner.take = (command) => { if (command.op === "stop") rig.mac.setOnline(false); else take(command) }
  await pick("Goal options", "Stop and delete…")
  await me.page.getByRole("alertdialog").getByRole("button", { name: "Stop and delete" }).click()
  await me.page.getByText("“Oil the hinges” wasn’t deleted, because Remy isn’t connected.").waitFor()
  await group("Reading room").getByRole("button", { name: /Oil the hinges/ }).waitFor()
  runner.take = take
  rig.mac.setOnline(true)
  await until("the Mac never came back", () => rig.mac.features?.includes("runner.v1"))
  runner.hello()
  assert.ok(await one("thread", thread))
})

test("a goal with a plan takes a new name, and its chat goes with it", async () => {
  const project = (await all("project")).find(({ name }) => name === "Reading room").id
  const plan = await rig.cloud.priorPlan(rig.account, project, "Open the garden door", [{ id: "door", title: "Open it", text: "Open it", agent: "remy", runner: mac, after: [] }])
  const { thread } = await until("the plan never came to rest", async () => { const it = await one("plan", plan); return it.state !== "drafting" && !(await one("thread", it.thread))?.active && it })
  await goal("Reading room", /Open the garden door/)
  await pick("Goal options", "Delete")
  await me.page.getByText("Deleting “Open the garden door”").waitFor()
  await me.page.keyboard.press("Meta+z")
  await heading("Open the garden door").waitFor()
  await button("Goal options").click()
  await item("Rename").click()
  await me.page.getByRole("textbox", { name: "Name" }).fill("Garden door")
  await me.page.keyboard.press("Enter")
  await heading("Garden door").waitFor()
  await group("Reading room").getByRole("button", { name: /Garden door/ }).waitFor()
  await pick("Goal options", "Delete")
  await until("the plan was never deleted", async () => !(await one("plan", plan)))
  assert.equal(await one("thread", thread), undefined)
})

test("deleting a project says what goes, stops its work first, and keeps its bots, paused", async () => {
  const id = await elsewhere({ op: "project.create", project: { name: "Harbour Books shop", prefix: "SHOP", repos: [{ repo: "acme/shop" }] } })
  runner.folders.push({ folder: "shop", name: "Harbour Books shop", repo: "acme/shop" })
  runner.hello()
  await until("The shop never opened", async () => (await all("project")).find((p) => p.id === id)?.folders.some((f) => f.folder === "shop"))
  const other = await elsewhere({ op: "project.create", project: { name: "Garden", prefix: "GARD", repos: [] } })
  const issue = await elsewhere({ op: "issue.create", issue: { title: "Sort the picture books", project: id } })
  const spared = await elsewhere({ op: "issue.create", issue: { title: "Plant the bulbs", project: other } })
  const bot = await elsewhere({ op: "agent.create", agent: { name: "Shelver", instructions: "Keep the shelves in order.", tools: ["code"], project: id, runner: mac } })
  const thread = await elsewhere({ op: "thread.create", project: id, runner: mac, text: "Add a page for picture books" })
  await until("the work never started", () => runner.started.find((run) => run.thread === thread))
  await project("Harbour Books shop")
  const menu = group("Harbour Books shop").getByRole("button", { name: "Project options" })
  await menu.click()
  await item("Stop and delete…").click()
  const card = me.page.getByRole("alertdialog")
  await card.getByText("Its chats, issues and plans are deleted for good. Its bots stay, paused. Your own folders and GitHub aren’t touched.").waitFor()
  await card.getByRole("button", { name: "Cancel" }).click()
  assert.ok(await one("project", id))
  await pick("Project options", "Stop and delete…", menu)
  await card.waitFor()
  await me.page.keyboard.press("Tab")
  assert.equal(await card.getByRole("button", { name: "Stop and delete" }).evaluate((it) => it === document.activeElement), true)
  await me.page.keyboard.press("Enter")
  await until("the project was never deleted", async () => !(await one("project", id)))
  assert.deepEqual([await one("thread", thread), await one("issue", issue)], [undefined, undefined])
  assert.ok(await one("issue", spared))
  const { paused, project: its } = await one("agent", bot)
  assert.deepEqual([paused, its], [true, undefined])
  await me.page.getByText("Deleted “Harbour Books shop”").waitFor()
})

test("the row that search shows as chosen is never under Ask Remy", async () => {
  await area("Home")
  await search("s")
  const chosen = me.page.locator("[cmdk-item][data-selected=true]")
  for (let down = 0; down < 14; down++) {
    await me.page.keyboard.press("ArrowDown")
    if (/^Ask Remy “/.test(await chosen.innerText())) break
    const row = await chosen.boundingBox(), ask = await me.page.locator("[cmdk-item]").filter({ hasText: "Ask Remy “s”" }).boundingBox()
    assert.ok(row.y + row.height <= ask.y, `row ${down + 1} is under Ask Remy`)
  }
  await me.page.keyboard.press("Escape")
})

test("search runs the row it shows as chosen, and a question never starts a command", async () => {
  await area("Home")
  await search("new contact")
  await me.page.keyboard.press("Enter")
  await me.page.getByRole("dialog").getByRole("textbox", { name: "Name", exact: true }).waitFor()
  await me.page.keyboard.press("Escape")
  const before = (await all("thread")).length
  await search("how do I stop everything")
  await me.page.keyboard.press("Enter")
  await heading("how do I stop everything").waitFor()
  await search("new contact")
  await me.page.keyboard.press("Meta+Enter")
  await heading("new contact").waitFor()
  assert.equal((await all("thread")).length, before + 2)
})
