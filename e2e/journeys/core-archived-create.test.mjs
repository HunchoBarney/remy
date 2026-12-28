import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"

test("Create finds and opens archived history without bringing it back", async (t) => {
  const rig = await startRig({ next: true })
  let me
  t.after(async () => { await me?.close(); await rig.stop() })
  for (let i = 0; !rig.mac.features?.includes("core.v1") && i < 200; i++) await new Promise((done) => setTimeout(done, 50))
  assert.ok(rig.mac.features?.includes("core.v1"), "the synthetic Mac never connected to Core")
  const get = (query) => rig.mac.ask({ type: "core.get", query })
  const change = async (command) => {
    const reply = await rig.mac.ask({ type: "core.change", key: randomUUID(), command })
    assert.notEqual(reply.type, "error", reply.error)
    return reply.made
  }
  const thread = async (id) => (await get({ op: "read", kind: "thread", id })).changes.find(({ kind }) => kind === "thread").object
  const runs = async (id) => (await get({ op: "list", kind: "run", thread: id })).changes.map(({ object }) => object.id)
  const oldProject = "Harbour library", newProject = "Hilltop library", title = "Check the return slots"
  const message = "The blue return slot was replaced on Tuesday."
  const past = await change({ op: "project.create", project: { name: oldProject, prefix: "HARB" } })
  const now = await change({ op: "project.create", project: { name: newProject, prefix: "HILL" } })
  const archived = await change({ op: "thread.create", project: past, title, text: message })
  for (let i = 0; i < 200 && (await thread(archived)).active; i++) await new Promise((done) => setTimeout(done, 50))
  await change({ op: "thread.update", thread: archived, set: { title, archived: true } })
  const active = await change({ op: "thread.create", project: now, title })
  const recent = await runs(archived)

  me = await person(rig, { width: 1263, height: 686, dark: true })
  const { page } = me
  await page.getByRole("navigation", { name: "Areas" }).getByRole("button", { name: "Create", exact: true }).click()
  const side = page.getByRole("navigation", { name: "Create", exact: true })
  await side.getByRole("button", { name: "Find a goal", exact: true }).click()
  const find = side.getByRole("textbox", { name: "Find a goal" })
  await find.fill("return slots")
  const archive = side.getByRole("list", { name: "Archived", exact: true })
  await archive.getByText(title, { exact: true }).waitFor()
  await side.getByRole("region", { name: newProject }).getByRole("button", { name: new RegExp(title) }).waitFor()
  const mark = rig.mac.pageFrames.length
  const main = page.getByRole("main")
  const history = main.getByRole("log", { name: "Archived conversation" })
  await archive.getByRole("button", { name: new RegExp(title) }).focus({ timeout: 4_000 })
  await page.keyboard.press("Enter")
  await history.getByText(message, { exact: true }).waitFor()
  assert.equal(await main.getByRole("textbox").count(), 0)
  assert.ok(!rig.mac.pageFrames.slice(mark).some(({ to, message }) => to === "mac" && message.type === "core.change"))

  await find.fill("")
  await archive.waitFor({ state: "hidden" })
  assert.equal(await history.getByText(message, { exact: true }).count(), 1)
  await side.getByRole("button", { name: /^Issues/ }).click()
  await main.getByRole("button", { name: "All projects" }).click()
  await page.getByRole("option", { name: newProject }).click()
  await main.getByRole("button", { name: newProject }).waitFor()
  await find.fill("return slots")
  await archive.getByRole("button", { name: new RegExp(title) }).click()
  await history.getByText(message, { exact: true }).waitFor()

  await find.press("Enter")
  await history.waitFor({ state: "hidden" })
  await main.getByRole("heading", { name: title, exact: true }).waitFor()
  assert.equal((await thread(archived)).archived, true)
  assert.equal((await thread(active)).archived, undefined)
  assert.deepEqual(await runs(archived), recent)
  assert.deepEqual(await runs(active), [])
})
