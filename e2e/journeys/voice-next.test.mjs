import assert from "node:assert/strict"
import { after, before, test } from "node:test"
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"

/** Talking in the new app, where work is in threads. */
let rig, me
const until = async (what, look, wait = 10_000) => { for (const from = Date.now(); Date.now() - from < wait;) { const found = await look(); if (found) return found; await new Promise((done) => setTimeout(done, 30)) } assert.fail(what) }
const get = (query) => rig.mac.ask({ type: "core.get", query })
const threads = async () => (await get({ op: "list", kind: "thread" })).changes.map(({ object }) => object)
const said = async (id) => (await get({ op: "read", kind: "thread", id })).events.flatMap(({ body }) => (body.type === "message" ? [[body.from, body.text]] : []))
const mic = () => me.page.getByRole("button", { name: "Talk to Remy" }).first()
const pill = () => me.page.getByRole("group", { name: "Microphone open" })
const area = (name) => me.page.getByRole("navigation", { name: "Areas" }).getByRole("button", { name, exact: true }).click()

before(async () => { rig = await startRig({ core: true, connected: ["gmail", "googlecalendar"], talk: true, keysVars: { RESPONSES_PER_MINUTE: "600" } }); me = await person(rig); await mic().waitFor() })
after(async () => { await me?.close(); await rig?.stop() })

test("what he says on Home starts a conversation that opens in front of him, and the answer is read out", async () => {
  await mic().click()
  await pill().waitFor()
  const turn = await rig.mac.speak("What's on my calendar tomorrow?")
  assert.match(turn.answer, /Lunch with Jordan/)
  assert.ok(turn.aloud)
  await me.sees(/Lunch with Jordan/)
  assert.deepEqual((await threads()).map(({ title }) => title), ["What's on my calendar tomorrow?"])
  await me.shot("voice-next-answer")
})

test("what he says next goes on in the conversation he is looking at", async () => {
  await rig.mac.speak("Find the parking permit email")
  const [one, ...more] = await threads()
  assert.equal(more.length, 0)
  assert.deepEqual((await said(one.id)).filter(([from]) => from === "me").map(([, text]) => text), ["What's on my calendar tomorrow?", "Find the parking permit email"])
})

test("an email waits for his tap: a spoken yes sends nothing, and a tap sends it once", async () => {
  assert.match((await rig.mac.speak("Reply to Dana saying Both changes are fine, please send it")).answer, /needs your tap first/)
  for (const yes of ["yes", "yes, send it", "go ahead"]) assert.match((await rig.mac.speak(yes)).answer, /needs a tap/)
  assert.equal(rig.services.outbox.length, 0)
  await me.shot("voice-next-card")
  await me.page.getByRole("main").getByRole("button", { name: /^(Send|Yes|Send it|Reply)$/ }).first().click()
  await until("the email never went", () => rig.services.outbox.length > 0)
  await new Promise((done) => setTimeout(done, 1500))
  assert.deepEqual(rig.services.outbox.map(({ to }) => to), ["dana@acme.co"])
})

test("with the Dock open his words go there and he stays where he is, and closing the microphone works from any area", async () => {
  await area("Calendar")
  await pill().waitFor()
  await me.page.getByTitle("Remy (⌘J)").click()
  const [chat, ...more] = await threads()
  assert.equal(more.length, 0)
  await until("the Dock never said where his words go", () => aim() === chat.id)
  assert.match((await rig.mac.speak("What's on my calendar tomorrow?")).answer, /Lunch with Jordan/)
  await me.page.getByRole("complementary", { name: "Remy" }).getByText(/Lunch with Jordan/).first().waitFor()
  assert.equal((await threads()).length, 1)
  assert.equal((await his(chat.id)).at(-1), "What's on my calendar tomorrow?")
  assert.equal(await me.page.locator("[data-shell=next]").getAttribute("data-area"), "calendar")
  await me.shot("voice-next-dock")
  await me.page.getByRole("button", { name: "Close microphone" }).click()
  await pill().waitFor({ state: "detached" })
  assert.equal(rig.mac.talking, false)
})

/** Where the page last said his words go. */
const aim = () => rig.mac.pageFrames.findLast(({ to, message }) => to === "mac" && message.type === "core.watch" && message.talk !== undefined)?.message.talk
const since = async (before) => (await threads()).filter(({ id }) => !before.includes(id))
const his = async (id) => (await said(id)).filter(([from]) => from === "me").map(([, text]) => text)

test("a conversation from an earlier talk that arrives late doesn't take what he says in the next one", async () => {
  await me.page.getByTitle("Remy (⌘J)").click()
  await me.page.getByRole("complementary", { name: "Remy" }).waitFor({ state: "detached" })
  const before = (await threads()).map(({ id }) => id)
  const send = rig.mac.send.bind(rig.mac), late = []
  rig.mac.send = (message) => (message.type === "core.changed" ? late.push(message) : send(message))
  rig.mac.talk("listening")
  await pill().waitFor()
  await rig.mac.speak("What's on my calendar tomorrow?")
  await me.page.getByRole("button", { name: "Close microphone" }).click()
  await pill().waitFor({ state: "detached" })
  rig.mac.talk("listening")
  await pill().waitFor()
  rig.mac.send = send
  late.forEach(send)
  await new Promise((done) => setTimeout(done, 300))
  await rig.mac.speak("Find the parking permit email")
  assert.equal((await since(before)).length, 2)
  rig.mac.talk("standby")
})

test("with the window closed, each talk is a new conversation, which opens with the window and goes on there", async () => {
  await pill().waitFor({ state: "detached" })
  const errors = [...me.errors]
  await me.close()
  await until("the page never closed", () => !rig.mac.pages.size)
  const before = (await threads()).map(({ id }) => id)
  rig.mac.talk("listening")
  await rig.mac.speak("What's on my calendar tomorrow?")
  rig.mac.talk("standby")
  assert.equal((await since(before)).length, 1)
  rig.mac.talk("listening")
  await rig.mac.speak("Find the parking permit email")
  const now = (await since(before)).find(({ title }) => /parking permit/.test(title))
  me = await person(rig)
  await pill().waitFor()
  await until("the conversation he is in never opened", () => aim() === now.id)
  await rig.mac.speak("What's on my calendar tomorrow?")
  assert.equal((await since(before)).length, 2)
  assert.deepEqual(await his(now.id), ["Find the parking permit email", "What's on my calendar tomorrow?"])
  rig.mac.talk("standby")
  assert.deepEqual(errors, [])
})

test("Close microphone works on the first press inside Search without losing the query or conversation", async () => {
  const { page } = me
  const chat = aim()
  assert.ok(chat)
  const from = rig.mac.pageFrames.length
  const voice = () => rig.mac.pageFrames.slice(from).flatMap(({ to, message }) => to === "mac" && /^voice\./.test(message.type) ? [message.type] : [])
  const input = page.getByPlaceholder("Search or ask Remy")
  const close = page.locator('button[aria-label="Close microphone"]:visible')
  const focused = (element) => element.evaluate((el) => document.activeElement === el)
  const query = "Northwest quarterly planning"
  const search = async (width) => {
    await page.setViewportSize({ width, height: 686 })
    rig.mac.talk("listening", "Find the most recent presentation from the Northwest quarterly planning meeting")
    await pill().waitFor()
    await page.keyboard.press("Meta+k")
    await input.waitFor()
    await until("Search never took focus", () => focused(input))
    await input.fill(query)
  }

  await page.emulateMedia({ colorScheme: "dark" })
  await search(1263)
  const { x, y, width, height } = await close.boundingBox()
  const press = () => page.mouse.click(x + width / 2, y + height / 2)
  const send = rig.mac.send.bind(rig.mac), held = []
  rig.mac.send = (message) => message.type === "voice" && message.state === "standby" ? held.push(message) : send(message)
  try {
    await press()
    await until("the first click did nothing", async () => held.length || !(await input.isVisible()))
    assert.deepEqual(voice(), ["voice.stop"])
    await press()
    assert.ok(await focused(input))
    await page.keyboard.type(" notes")
  } finally {
    rig.mac.send = send
    held.forEach(send)
  }
  await pill().waitFor({ state: "detached" })
  assert.equal(await input.inputValue(), query + " notes")
  assert.ok(await focused(input))
  await page.keyboard.press("Escape")
  await input.waitFor({ state: "detached" })
  assert.deepEqual(voice(), ["voice.stop"])
  assert.equal(aim(), chat)

  await search(540)
  await page.keyboard.press("Tab")
  assert.ok(await focused(close))
  await page.keyboard.press("Enter")
  await pill().waitFor({ state: "detached" })
  assert.ok(await focused(input))
  assert.equal(await input.inputValue(), query)
  await page.keyboard.press("Escape")
  await input.waitFor({ state: "detached" })
  assert.deepEqual(voice(), ["voice.stop", "voice.stop"])
  assert.equal(aim(), chat)
  assert.equal(rig.mac.talking, false)
})

test("a talk that starts as the window opens doesn't go on in the last one", async () => {
  for (const first of ["the talk", "the page"]) {
    const errors = [...me.errors]
    await me.close()
    await until("the page never closed", () => !rig.mac.pages.size)
    const before = (await threads()).map(({ id }) => id)
    if (first === "the talk") {
      rig.mac.talk("listening")
      me = await person(rig)
      await pill().waitFor()
      await new Promise((done) => setTimeout(done, 300))
      await rig.mac.speak("Find the parking permit email")
    } else {
      const hello = rig.mac.hello.bind(rig.mac)
      let held
      rig.mac.hello = () => { held = true }
      const opening = person(rig)
      await until("the page never started", () => held)
      rig.mac.talk("listening")
      await rig.mac.speak("Find the parking permit email")
      rig.mac.hello = hello
      hello()
      me = await opening
      await pill().waitFor()
    }
    const [now, ...more] = await since(before)
    assert.equal(more.length, 0, first)
    await until("the conversation he is in never opened", () => aim() === now.id)
    rig.mac.talk("standby")
    assert.deepEqual(errors, [])
  }
})

for (const delayed of [false, true]) for (const [modifier, onRepeat] of [[""], ["Meta"], ["Control"], ["Meta", true], ["Control", true]]) {
  test(`holding ${modifier && !onRepeat ? modifier + "+" : ""}Enter on Close${onRepeat ? " then adding " + modifier : ""} never runs a Search command (${delayed ? "delayed" : "immediate"} standby)`, async (t) => {
    const { page } = me
    const { keyboard } = page
    const input = page.getByPlaceholder("Search or ask Remy")
    t.after(async () => {
      if (await input.isVisible()) await keyboard.press("Escape")
      await input.waitFor({ state: "detached" })
      rig.mac.talk("standby")
      await pill().waitFor({ state: "detached" })
    })
    const talk = page.getByRole("option", { name: "Talk to Remy", exact: true })
    const selected = () => talk.getAttribute("aria-selected").then((value) => value === "true")
    const close = page.getByRole("button", { name: "Close microphone" })
    const from = rig.mac.pageFrames.length
    const actions = () => rig.mac.pageFrames.slice(from).flatMap(({ to, message }) => {
      if (to !== "mac") return []
      if (message.type === "core.change") return [message.command.op]
      return message.type.startsWith("voice.") ? [message.type] : []
    })
    rig.mac.talk("listening")
    await pill().waitFor()
    await keyboard.press("Meta+k")
    await input.fill("Talk to Remy")
    await until("Talk to Remy was not selected", selected)
    await keyboard.press("Tab")
    assert.ok(await close.evaluate((el) => document.activeElement === el))
    const send = rig.mac.send.bind(rig.mac), held = []
    if (delayed) rig.mac.send = (message) => message.type === "voice" && message.state === "standby" ? held.push(message) : send(message)
    try {
      if (modifier && !onRepeat) await keyboard.down(modifier)
      await keyboard.down("Enter")
      if (delayed) await until("no stop to confirm", () => held.length)
      else await close.waitFor({ state: "detached" })
      assert.ok(await input.evaluate((el) => document.activeElement === el))
      if (onRepeat) await keyboard.down(modifier)
      await keyboard.down("Enter")
    } finally {
      await keyboard.up("Enter")
      if (modifier) await keyboard.up(modifier)
      rig.mac.send = send
      held.forEach(send)
    }
    await until("the microphone stayed open", async () => actions().length > 1 || !(await close.isVisible()))
    assert.deepEqual(actions(), ["voice.stop"])
    assert.equal(await input.inputValue(), "Talk to Remy")
    await keyboard.press("ArrowDown")
    await until("the next result was not selected", async () => actions().length > 1 || !(await talk.isVisible()) || !(await selected()))
    assert.deepEqual(actions(), ["voice.stop"])
    assert.ok(await talk.isVisible())
    await keyboard.press("ArrowUp")
    await until("Talk to Remy was not selected again", selected)
    assert.deepEqual(actions(), ["voice.stop"])
    await keyboard.press("Enter")
    await input.waitFor({ state: "detached" })
    await pill().waitFor()
    assert.deepEqual(actions(), ["voice.stop", "voice.start"])
  })
}

test("nothing in the page broke", () => assert.deepEqual(me.errors, []))
