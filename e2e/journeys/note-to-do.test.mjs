import assert from "node:assert/strict"
import { after, before, test } from "node:test"
import { setClock } from "../lib/clock.mjs"
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"

setClock()
const id = "workshop", title = "Workshop notes — 釉薬の見本", originalBody = "Choose a set of samples."
const body = "Choose a set of samples. Keep the blue and green separately."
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
  assert.equal(seed("zz-kiln", "Kiln notes", "", false).note.version, 1)
  assert.equal(seed(id, title, originalBody, false).note.version, 1)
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
  assert.equal(await box("Note title").inputValue(), title)
  const original = saved()
  assert.equal(original.version, 1)
  const noteWrites = []
  const released = Promise.withResolvers()
  const saving = Promise.withResolvers()
  await me.context.route("**/native/notes?*", async (route) => {
    const { request } = route.request().postDataJSON()
    if (request.op === "save" || request.op === "delete") noteWrites.push(request)
    if (request.op === "save" && request.note.id === id) {
      saving.resolve(request.note)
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
    await noteText().fill(body)
    await me.page.getByRole("status").filter({ hasText: "Saving…" }).waitFor()
    const { editedAt } = await saving.promise
    assert.deepEqual(noteWrites, [{ op: "save", note: { ...original, body, editedAt } }], "only the body edit is in flight")
    assert.deepEqual(saved(), original, "the latest words aren't on disk yet")
    await startToDo()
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
    assert.deepEqual(saved(), original)

    await startToDo()
    assert.equal(await box("New to-do").inputValue(), "", "the canceled draft was discarded")
    await box("New to-do").fill(task + " tomorrow 3 pm")
    await button("Add").click()
    await box("New to-do").waitFor({ state: "detached" })
    assert.deepEqual(creations(), [{ title: task, assignee: "me", due: Date.parse("2026-12-23T23:00:00Z") }])
    assert.equal(presses().some(({ type }) => type === "tasks.create" || type === "request"), false)
    assert.equal(await box("Note title").inputValue(), title)
    assert.equal(await noteText().innerText(), body)
    assert.deepEqual(saved(), original)
  } finally {
    released.resolve()
  }

  await me.page.getByRole("status").filter({ hasText: /^Saved$/ }).waitFor()
  const note = saved()
  assert.deepEqual(note, { ...original, body, version: 2, editedAt: note.editedAt }, "only the original note edit was saved")
  assert.deepEqual(notes({ op: "history", id }).notes, [note, original], "the to-do did not change the note history")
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
  const row = me.page.getByRole("option", { name: task })
  await row.click()
  await button("Edit title").click()
  assert.equal(await box("Title").inputValue(), task)
  assert.equal(creations().length, 1, "no to-do was added again")
  assert.equal(noteWrites.length, 1, "only the original note edit attempted a write")
  assert.deepEqual(me.errors, [])
})

const startToDo = async () => {
  await options().click()
  await newToDo().click()
  await box("New to-do").waitFor()
}

function holdCreateReply(task) {
  const mac = rig.mac
  const from = mac.pageFrames.length
  const presses = () => mac.pageFrames.slice(from)
    .filter(({ to, message }) => to === "mac" && message.type === "core.change" && message.command.op === "issue.create")
    .map(({ message }) => message)
  const { promise: committed, resolve, reject } = Promise.withResolvers()
  const timer = setTimeout(() => reject(new Error("No create receipt reached the synthetic Mac")), 15_000).unref()
  const send = mac.send
  mac.send = function (message) {
    const first = presses()[0]
    if (first?.command.issue.title === task && first.id === message.id) {
      clearTimeout(timer)
      return resolve(message)
    }
    send.call(this, message)
  }
  return { presses, committed, restore: () => { clearTimeout(timer); mac.send = send } }
}

const storedToDos = async (title) => {
  const result = await rig.mac.ask({ type: "core.get", query: { op: "list", kind: "issue" } })
  assert.equal(result.type, "core")
  return result.changes.flatMap(({ object }) => object?.title === title ? [object] : [])
}

test("a committed Add with no reply keeps its words and one task across notes", async () => {
  const task = "Check kiln hinges", words = task + " tomorrow 3 pm", other = "Bring gloves — 作業用"
  const note = saved()
  await me.reopen()
  await me.go("Notes")
  await button(/^Workshop notes/).click()
  await startToDo()
  const held = holdCreateReply(task)
  try {
    await box("New to-do").fill(words)
    await button("Add").click()
    const receipt = await held.committed
    assert.equal(receipt.type, "core")
    assert.ok(receipt.made, "the withheld reply is a real create receipt")
    const [created] = await storedToDos(task)
    assert.equal(created.id, receipt.made, "Brain committed before the page saw a receipt")

    await button(/^Kiln notes/).click()
    await startToDo()
    assert.equal(await box("New to-do").inputValue(), "")
    await box("New to-do").fill(other)
    await button(/^Workshop notes/).click()
    await box("New to-do").waitFor()
    assert.equal(await box("New to-do").inputValue(), words)
    await me.page.getByRole("alert").filter({ hasText: "couldn’t confirm whether this to-do was added" }).waitFor({ timeout: 35_000 })
    assert.equal(await box("New to-do").inputValue(), words)
    assert.equal(held.presses().length, 1, "navigation and timeout did not issue another write")

    await button("Retry Add").click()
    await box("New to-do").waitFor({ state: "detached" })
    const [first, retry] = held.presses()
    assert.equal(held.presses().length, 2)
    assert.notEqual(retry.id, first.id, "a new transport request")
    assert.equal(retry.key, first.key, "the same creation identity")
    assert.deepEqual(retry.command, first.command)
    assert.deepEqual(await storedToDos(task), [created], "retry resolved to the original task")
    assert.deepEqual(saved(), note, "neither Add touched the note")

    await button(/^Kiln notes/).click()
    assert.equal(await box("New to-do").inputValue(), other)
    await button("Cancel").click()
    await startToDo()
    assert.equal(await box("New to-do").inputValue(), "", "Cancel still discards only this draft")
    await button("Cancel").click()
    assert.equal(held.presses().length, 2)
  } finally { held.restore() }
  assert.deepEqual(me.errors, [])
})

test("reloading before a committed Add reply never resends it or guesses the outcome", async () => {
  const task = "Clean the test shelf"
  await me.reopen()
  await me.go("Notes")
  await button(/^Workshop notes/).click()
  await startToDo()
  const held = holdCreateReply(task)
  try {
    await box("New to-do").fill(task)
    await button("Add").click()
    const receipt = await held.committed
    assert.equal(receipt.type, "core")
    assert.ok(receipt.made)
    const before = await storedToDos(task)
    assert.deepEqual(before.map(({ id }) => id), [receipt.made])

    await me.reopen()
    await me.go("Notes")
    await button(/^Workshop notes/).click()
    await startToDo()
    assert.equal(await box("New to-do").inputValue(), "")
    await me.page.getByText("If an earlier Add wasn’t confirmed, check To-dos before adding it again.", { exact: true }).waitFor()
    assert.equal(await button("Retry Add").count(), 0)
    assert.equal(await button("Add").isDisabled(), true)
    assert.equal(held.presses().length, 1, "reload and reopening the composer never resend an Add")
    assert.deepEqual(await storedToDos(task), before)
    await button("Cancel").click()
    await me.go("Tasks")
    assert.equal(await box("New to-do").inputValue(), otherDraft)
    await me.page.getByRole("option", { name: task }).waitFor()
  } finally { held.restore() }
  assert.deepEqual(me.errors, [])
})

test("Retry Add keeps the original due day when the first write never reached Brain and the time zone changes", {
  skip: process.env.REMY_RIG_ENGINE === "webkit" && "Chromium time zone override",
}, async () => {
  await me.close()
  me = await person(rig, { width: 1263, height: 686, dark: true, timezoneId: null })
  const browser = await me.context.newCDPSession(me.page)
  const setZone = async (timezoneId) => {
    await browser.send("Emulation.setTimezoneOverride", { timezoneId })
    assert.equal(await me.page.evaluate(() => new Intl.DateTimeFormat().resolvedOptions().timeZone), timezoneId)
  }
  await setZone("America/Los_Angeles")
  await me.go("Notes")
  await button(/^Workshop notes/).click()

  for (const [task, suffix, due, dueDay] of [
    ["Replace the kiln shelf", "tomorrow", "2026-12-24T07:59:59Z", "2026-12-23"],
    ["Inspect the clay rack", "tomorrow at 3 pm", "2026-12-23T23:00:00Z", undefined],
  ]) {
    await setZone("America/Los_Angeles")
    const sent = []
    const mac = rig.mac, forward = mac.forward
    mac.forward = function (message) {
      if (message.type === "core.change" && message.command.op === "issue.create" && message.command.issue.title === task) {
        sent.push(message)
        if (sent.length === 1) return true
      }
      return forward.call(this, message)
    }
    try {
      await startToDo()
      await box("New to-do").fill(task + " " + suffix)
      await button("Add").click()
      await me.page.getByRole("alert").filter({ hasText: "couldn’t confirm whether this to-do was added" }).waitFor({ timeout: 35_000 })
      const [first] = sent
      assert.equal(sent.length, 1)
      assert.ok(first.key)
      assert.deepEqual(first.command, { op: "issue.create", issue: { title: task, assignee: "me", due: Date.parse(due), ...(dueDay && { due_day: dueDay }) } })
      assert.deepEqual(await storedToDos(task), [], "the original write never committed")

      await setZone("America/New_York")
      assert.equal(sent.length, 1, "the time zone change did not send a write")
      await button("Retry Add").click()
      await box("New to-do").waitFor({ state: "detached" })
      const [, retry] = sent
      assert.equal(sent.length, 2)
      assert.notEqual(retry.id, first.id)
      assert.equal(retry.key, first.key)
      assert.deepEqual(retry.command, first.command, "a retry does not convert a calendar day to a time")
      const saved = await storedToDos(task)
      assert.equal(saved.length, 1)
      assert.equal(saved[0].due, Date.parse(due))
      assert.equal(saved[0].due_day, dueDay)
    } finally { mac.forward = forward }
  }
  assert.deepEqual(me.errors, [])
})
