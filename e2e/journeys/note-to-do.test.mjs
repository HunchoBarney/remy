import assert from "node:assert/strict"
import { after, before, test } from "node:test"
import { setClock } from "../lib/clock.mjs"
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"

setClock()
const id = "workshop", originalTitle = "Workshop notes", originalBody = "Choose a set of samples."
const title = "Workshop notes — 釉薬の見本", body = "Choose a set of samples. Keep the blue and green separately."
const task = "Check glaze samples", otherDraft = "Book the kiln"
let rig, me
const notes = (request) => rig.mac.notes({ session: rig.mac.notesSession, request })
const saved = () => notes({ op: "list" }).notes.find((note) => note.id === id)
const button = (name) => me.page.getByRole("button", { name, exact: true })
const box = (name) => me.page.getByRole("textbox", { name, exact: true })
const noteText = () => me.page.locator('[aria-label="Note text"][contenteditable]')
const options = () => button("Note options")
const newToDo = () => me.page.getByRole("menuitem", { name: "New to-do", exact: true })

before(async () => {
  rig = await startRig({ core: true })
  const seed = (id, title, body, trashed) => notes({ op: "save", note: { id, title, body, trashed, version: 0, pinned: false, links: [], createdAt: Date.now(), editedAt: Date.now() } })
  assert.equal(seed(id, originalTitle, originalBody, false).note.version, 1)
  assert.equal(seed("old", "Old workshop notes", "", true).note.version, 1)
  me = await person(rig, { width: 1263, height: 686, dark: true })
})

after(async () => { await me?.close(); await rig?.stop() })

test("an open note stays in sight while he adds a normal to-do in his own words", async () => {
  await me.go("Tasks")
  await button("New to-do").click()
  await box("New to-do").fill(otherDraft)
  const from = rig.mac.pageFrames.length
  const presses = () => rig.mac.pageFrames.slice(from).filter(({ to }) => to === "mac").map(({ message }) => message)
  const creations = () => presses().filter(({ type, command }) => type === "core.change" && command.op === "issue.create").map(({ command }) => command.issue)

  await me.go("Notes")
  await box("Note title").waitFor()
  assert.equal(await box("Note title").inputValue(), originalTitle)
  const released = Promise.withResolvers()
  const saving = Promise.withResolvers()
  await me.page.route("**/native/notes?*", async (route) => {
    const { request } = route.request().postDataJSON()
    if (request.op === "save" && request.note.id === id) {
      saving.resolve()
      await released.promise
    }
    await route.continue()
  })
  const startToDo = async () => {
    await options().click()
    await newToDo().click()
    await box("New to-do").waitFor()
  }

  try {
    await box("Note title").fill(title)
    await noteText().fill(body)
    await startToDo()
    await me.page.getByRole("status").filter({ hasText: "Saving…" }).waitFor()
    await saving.promise
    assert.equal(saved().body, originalBody, "the latest words aren't on disk yet")
    assert.equal(await box("Note title").inputValue(), title)
    assert.equal(await noteText().innerText(), body)
    const [entry, editor] = await Promise.all([box("New to-do").boundingBox(), noteText().boundingBox()])
    assert.ok(entry && editor && entry.y + entry.height <= editor.y && editor.y < 686, "the task field does not cover the open note")
    assert.equal(await box("New to-do").inputValue(), "", "nothing was copied from the note or To-dos")
    assert.ok(await button("Add").isDisabled())

    await box("New to-do").fill("Don't make this")
    await button("Cancel").click()
    await box("New to-do").waitFor({ state: "detached" })
    assert.equal(await box("Note title").inputValue(), title)
    assert.deepEqual(creations(), [])
    assert.equal(saved().version, 1)

    await startToDo()
    assert.equal(await box("New to-do").inputValue(), "", "the canceled draft was discarded")
    await box("New to-do").fill(task + " tomorrow 3 pm")
    await button("Add").click()
    await box("New to-do").waitFor({ state: "detached" })
    assert.deepEqual(creations(), [{ title: task, assignee: "me", due: Date.parse("2026-12-23T23:00:00Z") }])
    assert.equal(presses().some(({ type }) => type === "tasks.create" || type === "request"), false)
    assert.equal(await box("Note title").inputValue(), title)
    assert.equal(await noteText().innerText(), body)
  } finally {
    released.resolve()
  }

  await me.page.getByRole("status").filter({ hasText: /^Saved$/ }).waitFor()
  const note = saved()
  assert.equal(note.title, title)
  assert.equal(note.body, body)
  assert.equal(note.version, 2, "only the original note edit was saved")
  await button("Trash").click()
  await box("Note title").waitFor()
  assert.equal(await box("Note title").inputValue(), "Old workshop notes")
  await options().click()
  await me.page.getByRole("menu").waitFor()
  assert.equal(await newToDo().count(), 0)
  await me.page.keyboard.press("Escape")

  await me.go("Tasks")
  assert.equal(await box("New to-do").inputValue(), otherDraft)
  await me.reopen()
  await me.go("Notes")
  await box("Note title").waitFor()
  assert.equal(await box("Note title").inputValue(), title)
  assert.equal(await noteText().innerText(), body)
  assert.deepEqual(saved(), note)
  await me.go("Tasks")
  const row = me.page.getByRole("option", { name: task, exact: true })
  await row.click()
  await button("Edit title").click()
  assert.equal(await box("Title").inputValue(), task)
  assert.deepEqual(me.errors, [])
})
