import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { after, before, test } from "node:test"
import { setClock } from "../lib/clock.mjs"
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"

/** What is finished but still switched off, switched on together, then off again on the same accounts. */
let rig, account
/** More model calls at once and a minute than jarvis-keys allows as shipped, so its limits don't decide these journeys. The last one runs without. */
const ROOM = { RESPONSES_IN_FLIGHT_PER_INSTALL: "64", RESPONSES_PER_MINUTE: "600" }
const settle = (ms) => new Promise((done) => setTimeout(done, ms))
const start = async (options) => {
  rig = await startRig({ connected: ["gmail", "googlecalendar"], keysVars: ROOM, ...options })
  for (let tries = 0; !rig.mac.features && tries < 200; tries++) await settle(50)
  assert.ok(rig.mac.features, "the Mac never came online")
}
before(setClock)
before(async () => { await start({ next: true }) })
after(async () => { await rig?.stop() })
const inbox = async () => (await rig.mac.ask({ type: "mail.list", view: { label: "INBOX" } })).page.rows
const find = async (subject) => (await inbox()).find((row) => row.subject === subject)
const change = (command) => rig.mac.ask({ type: "core.change", key: randomUUID(), command })
const reply = async (thread, text, hold) => {
  const read = await rig.mac.ask({ type: "mail.thread", account, thread })
  const compose = { key: randomUUID(), account, to: ["dana@acme.co"], subject: "Re: Contract redlines, need your OK", text, thread, shown: read.thread.seen }
  const ready = await rig.mac.ask({ type: "mail.prepare", compose, hold })
  assert.equal(ready.type, "mail.ready", ready.error)
  const said = await rig.mac.ask({ type: "mail.commit", compose, hold, permit: ready.permit })
  assert.equal(said.type, "mail.outbox", said.error)
  return compose.key
}
const went = async (text, wait = 10_000, { services } = rig) => { for (const until = Date.now() + wait; Date.now() < until; await settle(100)) if (services.outbox.some((one) => one.body === text)) return true; return false }

test("the Mac is offered Mail and the shared record", async () => {
  for (const one of ["mail.v1", "core.v1", "gmail.reply.once"]) assert.ok(rig.mac.features.includes(one), one)
  account = (await rig.mac.ask({ type: "mail.accounts" })).accounts[0].key
})

test("a new email is in Mail at once", async () => {
  rig.services.deliver({ from: "Theo Park <theo@acme.co>", subject: "Can you cover standup?", body: "I'm stuck at the dentist. Can you run standup tomorrow?" })
  assert.ok(await find("Can you cover standup?"))
})

test("archiving takes an email out of the Inbox in Gmail too, and it can be put back", async () => {
  const { id } = await find("Dinner Saturday?")
  assert.deepEqual((await rig.mac.ask({ type: "mail.change", account, threads: [id], change: "archive" })).done, [id])
  assert.equal(await find("Dinner Saturday?"), undefined)
  await rig.mac.ask({ type: "mail.change", account, threads: [id], change: "inbox" })
  assert.ok(await find("Dinner Saturday?"))
})

test("a trashed email can be found in Trash and put back", async () => {
  const { id } = await find("Dinner Saturday?")
  await rig.mac.ask({ type: "mail.change", account, threads: [id], change: "trash" })
  assert.equal(await find("Dinner Saturday?"), undefined)
  const trash = (await rig.mac.ask({ type: "mail.list", view: { label: "TRASH" } })).page.rows
  assert.deepEqual(trash.map((row) => row.id), [id])
  await rig.mac.ask({ type: "mail.change", account, threads: [id], change: "untrash" })
  assert.ok(await find("Dinner Saturday?"))
})

test("an answer taken back in time never goes, and one left alone goes once", async () => {
  const { id } = await find("Contract redlines, need your OK")
  const key = await reply(id, "Wait, not yet.", 3_000)
  await rig.mac.ask({ type: "mail.unsend", key })
  await reply(id, "Both are fine.", 1_000)
  assert.ok(await went("Both are fine."))
  await settle(3_500)
  assert.deepEqual(rig.services.outbox.map(({ body }) => body), ["Both are fine."])
})

test("Remy can write the answer from what the email says", async () => {
  const { id } = await find("Contract redlines, need your OK")
  assert.match((await rig.mac.ask({ type: "mail.help", account, thread: id, kind: "reply" })).text, /fine with me/)
})

test("an email he answered in Mail is no longer waiting on him", async () => {
  const me = await person(rig)
  try {
    await me.sees("Design review", 20_000)
    await me.page.getByRole("button", { name: /^All \d/ }).click()
    await me.page.getByRole("button", { name: /^Jordan Lee: Dinner/ }).first().waitFor()
    await me.page.getByRole("button", { name: /^Dana Wu: Contract redlines/ }).first().waitFor({ state: "detached", timeout: 15_000 })
  } finally { await me.close() }
})

test("Mail has Inbox's place in the sidebar, and he reads and answers an email there", async () => {
  const today = await startRig({ connected: ["gmail", "googlecalendar"], next: true, brainVars: { CORE: "off" } })
  let me
  try {
    me = await person(today)
    await me.sees("Design review", 20_000)
    assert.equal(await me.page.getByRole("navigation").getByText("Inbox", { exact: true }).count(), 0)
    await me.go("Mail")
    const row = me.page.getByRole("region", { name: "Conversations" }).getByRole("button", { name: /Dinner Saturday\?/ }).first()
    await row.click()
    await me.sees(/They need a number by tonight/)
    await me.page.getByRole("button", { name: "Reply", exact: true }).first().click()
    await me.page.getByRole("textbox", { name: "Message" }).fill("Yes, two of us.")
    await me.page.getByRole("button", { name: /^Send/ }).first().click()
    assert.ok(await went("Yes, two of us.", 30_000, today))
    assert.equal(today.services.outbox.filter(({ body }) => body === "Yes, two of us.").length, 1)
    assert.deepEqual(me.errors, [])
  } finally { await me?.close(); await today.stop() }
})

test("in the new app a to-do due today is in Calendar and within reach on Home, and both follow what he does to it", async (t) => {
  const own = await startRig({ connected: ["gmail", "googlecalendar"], next: true })
  t.after(() => own.stop())
  const me = await person(own)
  const title = "Water the ferns"
  const nav = (name, label) => me.page.getByRole("navigation", { name }).getByRole("button", { name: label }).click()
  const card = me.page.getByRole("dialog")
  const todos = async (tab = "Open") => {
    await me.go("Home")
    await nav("Home", /^To-dos/)
    await me.page.getByRole("tab", { name: new RegExp("^" + tab) }).click()
  }
  const day = (ahead) => me.page.evaluate((days) => { const at = new Date(); at.setDate(at.getDate() + days); return at.toLocaleDateString("en-CA") }, ahead)
  const date = async (ahead) => {
    await todos()
    await me.page.getByRole("option", { name: title }).click()
    await card.getByRole("button", { name: /Add a date|Change due date/ }).click()
    await card.getByLabel("Due date").fill(await day(ahead))
    await card.getByRole("button", { name: "Save", exact: true }).click()
    await card.getByRole("button", { name: /Change due date/ }).waitFor()
    await card.getByRole("button", { name: "Close" }).click()
  }
  const due = me.page.getByRole("region", { name: "Due today" })
  const listed = me.page.locator(".day-todos li").filter({ hasText: title })
  const shows = async (count) => {
    await me.go("Calendar")
    await due.waitFor()
    await due.getByRole("listitem").filter({ hasText: title }).nth(0).waitFor({ state: count ? "visible" : "detached" })
    assert.equal(await due.getByRole("listitem").filter({ hasText: title }).count(), count, "in Calendar")
    await me.go("Home")
    await nav("Home", "Today")
    await listed.nth(0).waitFor({ state: count ? "visible" : "detached" })
    assert.equal(await listed.count(), count, "on Home")
  }
  try {
    await me.sees("Design review", 20_000)
    await todos()
    await me.page.getByRole("button", { name: "New to-do" }).click()
    await me.page.getByRole("textbox", { name: "New to-do" }).fill(title)
    await me.page.keyboard.press("Enter")
    await me.page.getByRole("option", { name: title }).waitFor()
    await me.page.keyboard.press("Escape")
    await date(0)
    await shows(1)

    const more = me.page.locator(".day-work").getByRole("button", { name: /^Show \d+ more/ }).first()
    await more.click()
    const tick = me.page.locator(".day-todos").getByRole("button", { name: "Complete " + title })
    const reachable = await tick.evaluate((button) => { const box = button.getBoundingClientRect(); return button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)) })
    assert.ok(reachable, "a long middle column pushed the to-do out of the window")

    await date(2)
    await shows(0)
    await date(0)
    await shows(1)
    await me.go("Calendar")
    await due.getByRole("button", { name: "Complete " + title }).click()
    await shows(0)
    await todos("Done")
    await me.page.getByRole("option", { name: title }).click()
    await card.getByRole("button", { name: /Done$/ }).click()
    await me.page.getByRole("option", { name: "To do" }).click()
    await card.getByRole("button", { name: "Close" }).click()
    await shows(1)
    await me.go("Calendar")
    const open = () => due.getByRole("button", { name: title, exact: true }).click()
    await open()
    await card.getByRole("button", { name: "Close" }).click()
    await card.waitFor({ state: "detached" })
    assert.equal(await me.page.locator("[data-shell=next]").getAttribute("data-area"), "calendar", "opening a to-do left Calendar")
    await me.page.getByRole("button", { name: "Back", exact: true }).click()
    await me.page.locator("[data-shell=next][data-area=home]").waitFor()
    assert.equal(await card.count(), 0, "Back opened the closed to-do again")
    await me.go("Calendar")
    await open()
    await card.getByRole("button", { name: "Remove to-do" }).click()
    await shows(0)
    const kept = async () => (await own.mac.ask({ type: "core.get", query: { op: "list", kind: "issue" } })).changes.some(({ object }) => object.title === title)
    for (let tries = 0; await kept(); tries++) { assert.ok(tries < 200, "it was never removed"); await settle(50) }
    await shows(0)
    assert.deepEqual(me.errors, [])
  } finally { await me.close() }
})

test("in the new app three notices at once leave every to-do within reach, in To-dos and on Home", async (t) => {
  const own = await startRig({ connected: ["gmail", "googlecalendar"], next: true })
  t.after(() => own.stop())
  const me = await person(own, { height: 686 })
  const card = me.page.getByRole("dialog")
  const notices = me.page.locator("[data-sonner-toast]")
  const rows = me.page.getByRole("listbox", { name: "To-dos" }).getByRole("option")
  /** Every one of these he can't press, each scrolled as far into view as it goes. */
  const covered = (buttons) => buttons.evaluateAll((all) => all.filter((button) => {
    button.scrollIntoView({ block: "center", behavior: "instant" })
    const box = button.getBoundingClientRect()
    return !button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
  }).map((button) => button.closest("[role=option], li").innerText))
  try {
    await me.sees("Design review", 20_000)
    const today = await me.page.evaluate(() => new Date().toLocaleDateString("en-CA"))
    for (let n = 1; n <= 20; n++) {
      const said = await own.mac.ask({ type: "core.change", key: randomUUID(), command: { op: "issue.create", issue: { title: "Pack box " + n, assignee: "me", due_day: today } } })
      assert.ok(said.made, said.error)
    }
    await me.go("Tasks")
    await rows.filter({ hasText: "Pack box" }).nth(19).waitFor()
    // Undo stays for 6 seconds, which is too short to look at every row on a busy machine.
    await me.page.evaluate(() => { const real = window.setTimeout; window.setTimeout = (run, ms, ...rest) => real(run, ms === 6000 ? 600_000 : ms, ...rest) })
    for (let n = 1; n <= 3; n++) {
      await rows.filter({ hasText: "Pack box" }).first().click()
      await card.getByRole("button", { name: "Remove to-do" }).click()
      await card.waitFor({ state: "detached" })
      await notices.nth(n - 1).waitFor()
    }
    await settle(1_000)
    assert.equal(await notices.count(), 3)
    assert.deepEqual(await covered(rows.getByRole("button", { name: "Move" })), [], "covered in To-dos")
    await me.page.mouse.move(5, 5)
    for (let n = await rows.count(); n > 0; n--) await me.page.keyboard.press("ArrowDown")
    await settle(500)
    assert.equal(await rows.last().getAttribute("aria-selected"), "true")
    assert.ok(await rows.last().evaluate((row) => { const box = row.getBoundingClientRect(); return [0.1, 0.5, 0.9].every((at) => row.contains(document.elementFromPoint(box.x + box.width * at, box.y + box.height / 2))) }), "the arrow keys left the last to-do covered")
    const last = rows.last(), title = (await last.innerText()).match(/Pack box \d+/)[0]
    await last.getByRole("button", { name: "Move" }).click()
    await me.page.getByRole("dialog", { name: "Move to" }).getByRole("option", { name: "Done" }).click()
    await rows.filter({ hasText: new RegExp(title + "\\b") }).waitFor({ state: "detached" })

    await me.go("Home")
    await me.page.getByRole("navigation", { name: "Home" }).getByRole("button", { name: "Today" }).click()
    await me.page.setViewportSize({ width: 900, height: 686 })
    const ticks = me.page.locator(".day-todos").getByRole("button", { name: /^Complete Pack box/ })
    await ticks.first().waitFor()
    await settle(1_000)
    assert.equal(await notices.count(), 3)
    assert.deepEqual(await covered(ticks), [], "covered on Home")
    const edge = async (one, side) => { const box = await one.boundingBox(); return side === "left" ? box.x : box.x + box.width }
    const list = await edge(me.page.locator(".day-todos"), "left")
    for (const one of await notices.all()) assert.ok(await edge(one, "right") <= list, "a notice lies over his to-dos on Home")
    assert.deepEqual(me.errors, [])
  } finally { await me.close() }
})

test("in the new app a reminder due today is on Home and in Calendar with three overdue ones ahead of it", async (t) => {
  const own = await startRig({ connected: ["gmail", "googlecalendar"], next: true })
  t.after(() => own.stop())
  const { local, permissions } = own.mac.saved
  const reminder = (title, days) => ({ id: "mac:" + title, list: "mac:reminders", title, due: Date.now() + days * 86_400_000 })
  local.lists = [{ id: "mac:reminders", name: "Reminders" }]
  local.tasks = [reminder("Return the library books", -3), reminder("Pay the window cleaner", -2), reminder("Post the parcel", -1), reminder("Call the plumber", 0)]
  permissions.Reminders = true
  let me
  try {
    me = await person(own)
    const listed = me.page.locator(".day-todos li").filter({ hasText: "Call the plumber" })
    await me.go("Home")
    await listed.waitFor()
    await listed.scrollIntoViewIfNeeded()
    const tick = listed.getByRole("button", { name: "Complete Call the plumber" })
    assert.ok(await tick.evaluate((button) => { const box = button.getBoundingClientRect(); return button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)) }), "today's reminder cannot be reached")
    await me.go("Calendar")
    const due = me.page.getByRole("region", { name: "Due today" })
    await due.getByRole("button", { name: "Complete Call the plumber" }).click()
    await due.getByRole("button", { name: "Complete Call the plumber" }).waitFor({ state: "detached" })
    for (let tries = 0; !local.tasks.at(-1).done; tries++) { assert.ok(tries < 200, "the Mac never ticked it off"); await settle(50) }
    assert.deepEqual(me.errors, [])
  } finally { await me?.close() }
})

test("in the new app he answers an email in the Mail area, finds an old one with ⌘K, and writes to someone from People", async () => {
  const me = await person(rig)
  try {
    await me.sees("Design review", 20_000)
    await me.go("Mail")
    const folders = me.page.getByRole("navigation", { name: "Mail", exact: true })
    await folders.getByRole("button", { name: /^Sent/ }).waitFor()
    await me.page.getByRole("region", { name: "Conversations" }).getByRole("button", { name: /Dinner Saturday\?/ }).first().click()
    await me.sees(/They need a number by tonight/)
    await me.page.getByRole("button", { name: "Reply", exact: true }).first().click()
    await me.page.getByRole("textbox", { name: "Message" }).fill("Count me in.")
    await me.page.getByRole("button", { name: /^Send/ }).first().click()
    assert.ok(await went("Count me in.", 30_000))
    assert.equal(rig.services.outbox.filter(({ body }) => body === "Count me in.").length, 1)
    await me.page.getByRole("button", { name: /^Search/ }).first().click()
    await me.page.getByPlaceholder("Search or ask Remy").fill("truckee")
    await me.page.getByRole("option", { name: /Cabin keys/ }).click()
    await me.page.getByRole("dialog").getByText(/bring firewood/).first().waitFor()
    await me.page.keyboard.press("Escape")
    await me.go("Contacts")
    await me.page.getByRole("option", { name: /^Marcus Bell/ }).first().click()
    await me.page.getByRole("region", { name: "Contact details" }).getByRole("button", { name: "Email", exact: true }).click()
    await me.page.getByRole("dialog").getByTitle("marcus@northwindlabs.io", { exact: true }).waitFor()
    assert.equal(await me.page.locator("[data-shell=next]").getAttribute("data-area"), "mail")
    assert.deepEqual(me.errors, [])
  } finally { await me.close() }
})

test("Home's box and Ask Remy are one conversation, and Enter pressed while Remy is still opening goes once", async () => {
  const me = await person(rig)
  const panel = me.page.getByRole("complementary", { name: "Remy" })
  const askRemy = () => me.page.getByRole("button", { name: "Ask Remy" }).click()
  const reply = () => me.page.getByRole("main").getByRole("textbox", { name: "Reply" })
  const changes = (from, text) => rig.mac.pageFrames.slice(from).filter(({ to, message }) => to === "mac" && message.type === "core.change" && message.command.text === text).map(({ message }) => message.command)
  const offer = () => panel.getByRole("button", { name: "Draft a reply", exact: true })
  const until = async (found) => { for (const end = Date.now() + 10_000; !found(); await settle(100)) assert.ok(Date.now() < end, "never happened") }
  const send = rig.mac.send
  try {
    await me.sees("Design review", 20_000)
    await me.ask("What's on my calendar tomorrow?")

    await me.go("Home")
    await me.page.getByRole("main").getByRole("textbox").first().fill("And the day after?")
    await askRemy()
    await reply().waitFor()
    assert.equal(await reply().inputValue(), "And the day after?")
    assert.equal(await panel.count(), 0)
    await me.shot("one-conversation-from-home")
    let from = rig.mac.pageFrames.length
    await reply().press("Enter")
    await until(() => changes(from, "And the day after?").length)
    const chat = changes(from, "And the day after?")[0]
    assert.equal(chat.op, "thread.send")

    await me.go("Mail")
    await me.page.locator("[data-mail-reader]").waitFor()
    await me.page.keyboard.press("Escape")
    await me.page.locator("[data-mail-reader]").waitFor({ state: "detached" })
    await askRemy()
    await panel.getByText("What's on my calendar tomorrow?", { exact: true }).waitFor()
    from = rig.mac.pageFrames.length
    await panel.getByRole("textbox", { name: "Reply" }).fill("Who needs to know by tonight?")
    await me.page.keyboard.press("Enter")
    await until(() => changes(from, "Who needs to know by tonight?").length)
    const beside = changes(from, "Who needs to know by tonight?")[0]
    assert.deepEqual([beside.op, beside.thread], ["thread.send", chat.thread])
    await me.shot("one-conversation-beside-mail")

    // Beside an open email it is that email's chat, as before.
    await me.page.getByRole("region", { name: "Conversations" }).getByRole("button", { name: /Dinner Saturday\?/ }).first().click()
    await offer().waitFor()
    assert.equal(await panel.getByText("What's on my calendar tomorrow?", { exact: true }).count(), 0)

    // The Brain's record arrives late, as it does just after launch.
    const late = []
    rig.mac.send = (message) => message.type === "core" ? late.push(message) : send.call(rig.mac, message)
    await me.reopen()
    const box = me.page.getByRole("main").getByRole("textbox").first()
    await box.fill("Is anything due this week?")
    from = rig.mac.pageFrames.length
    await box.press("Enter")
    await box.press("Enter")
    // Ask Remy meanwhile leaves him in Home's box.
    await askRemy()
    assert.equal(await me.page.getByRole("complementary", { name: "Remy" }).count(), 0)
    assert.ok(await box.evaluate((el) => el === document.activeElement))
    await settle(500)
    assert.equal(changes(from, "Is anything due this week?").length, 0)
    rig.mac.send = send
    for (const message of late) send.call(rig.mac, message)
    await until(() => changes(from, "Is anything due this week?").length)
    await settle(1_000)
    assert.equal(changes(from, "Is anything due this week?").length, 1)

    // Left before it is ready, the words wait for him to send them.
    late.length = 0
    rig.mac.send = (message) => message.type === "core" ? late.push(message) : send.call(rig.mac, message)
    await me.reopen()
    const again = me.page.getByRole("main").getByRole("textbox").first()
    await again.fill("What did I miss?")
    from = rig.mac.pageFrames.length
    await again.press("Enter")
    await me.go("Calendar")
    rig.mac.send = send
    for (const message of late) send.call(rig.mac, message)
    await settle(2_000)
    await me.go("Home")
    await settle(1_000)
    assert.equal(await again.inputValue(), "What did I miss?")
    assert.equal(changes(from, "What did I miss?").length, 0)
    await again.press("Enter")
    await until(() => changes(from, "What did I miss?").length)
    assert.deepEqual(me.errors, [])
  } finally { rig.mac.send = send; await me.close() }
})

test("an email Remy asks to send says who it goes to and what it answers, and goes once with the words he left on the card", async () => {
  const me = await person(rig)
  const sent = () => rig.services.outbox.filter(({ to }) => /jordan\.lee@gmail\.com/.test(to))
  const before = sent().length
  const card = me.page.getByRole("article", { name: /^Reply .*jordan\.lee@gmail\.com/ })
  try {
    await me.sees("Design review", 20_000)
    await me.ask("Tell Jordan that Saturday works for two")
    await card.getByText("Jordan Lee jordan.lee@gmail.com").waitFor()
    const words = card.getByRole("textbox", { name: "Message" })
    assert.equal(await words.inputValue(), "Saturday works for two")
    await words.fill("Saturday works, but for three.\n\nSee you there.")
    await card.getByRole("button", { name: "Dinner Saturday?" }).click()
    await me.page.getByRole("heading", { name: "Dinner Saturday?" }).waitFor()
    await me.page.keyboard.press("Escape")
    await me.page.getByRole("navigation", { name: "Areas" }).getByRole("button", { name: "Home", exact: true }).click()
    await card.waitFor()
    assert.equal(await words.inputValue(), "Saturday works, but for three.\n\nSee you there.")
    assert.equal(sent().length, before)
    await card.getByRole("button", { name: "Send", exact: true }).dblclick()
    await card.waitFor({ state: "detached" })
    assert.ok(await went("Saturday works, but for three.\n\nSee you there."))
    await settle(1_500)
    assert.equal(sent().length, before + 1)
    assert.deepEqual(me.errors, [])
  } finally { await me.close() }
})

test("⌘K finds an event by its place, long past or months off, opens Calendar on its day, and says when it can't look", async () => {
  /** Early in his morning, above where Calendar's grid opens by itself. */
  const event = (summary, days) => {
    const start = new Date(Date.now() + days * 86_400_000).setUTCHours(13, 0, 0, 0)
    rig.services.world.events.push({ id: "evfar" + rig.services.world.events.length, summary, start, end: start + 3_600_000, tz: rig.mac.timeZone, location: "450 Sutter St", attendees: [], organizerSelf: true, organizer: "karan@example.com", status: "confirmed" })
    return new Date(start).toLocaleDateString("en-US", { timeZone: rig.mac.timeZone, month: "short", day: "numeric" })
  }
  const past = event("Dentist cleaning", -200)
  event("Dentist follow-up", 120)
  const me = await person(rig)
  try {
    await me.sees("Design review", 20_000)
    const search = async (words) => {
      await me.page.getByRole("button", { name: /^Search/ }).first().click()
      await me.page.getByPlaceholder("Search or ask Remy").fill(words)
    }
    await search("sutter")
    const rows = me.page.getByRole("dialog").getByRole("option", { name: /Dentist/ })
    await rows.nth(1).waitFor()
    const [first, second] = await rows.allInnerTexts()
    assert.match(first, /Dentist follow-up/)
    assert.ok(second.includes("Dentist cleaning") && second.includes(past), second)
    await rows.nth(1).click()
    await me.page.getByRole("dialog").getByText("450 Sutter St").waitFor()
    assert.equal(await me.page.locator("[data-shell=next]").getAttribute("data-area"), "calendar")
    await me.page.keyboard.press("Escape")
    const shown = me.page.getByRole("region", { name: "Calendar grid" }).getByText("Dentist cleaning").first()
    await shown.waitFor()
    await settle(500)
    assert.ok(await shown.evaluate((part) => new Promise((done) => new IntersectionObserver(([one]) => done(one.isIntersecting)).observe(part))), "the event is scrolled out of view")
    const fixed = rig.fault("GOOGLECALENDAR_EVENTS_LIST", { status: 503 })
    try {
      await search("plumber")
      await me.page.getByRole("dialog").getByText("Couldn’t search Calendar").waitFor()
    } finally { fixed() }
    assert.deepEqual(rig.services.calls.filter(({ tool }) => /^GOOGLECALENDAR_(?!.*(LIST|FIND|GET))/.test(tool)).map(({ tool }) => tool), [])
    assert.deepEqual(me.errors, [])
  } finally { await me.close() }
})

test("someone who wrote to him has a page in Contacts with their mail, and Email there writes to them in Mail", async () => {
  const today = await startRig({ connected: ["gmail", "googlecalendar"], next: true, brainVars: { CORE: "off" } })
  let me
  try {
    me = await person(today)
    await me.sees("Design review", 20_000)
    await me.go("Contacts")
    await me.page.getByRole("option", { name: /^Marcus Bell/ }).first().click()
    const page = me.page.getByRole("region", { name: "Contact details" })
    await page.getByRole("heading", { name: "Marcus Bell" }).waitFor()
    await page.getByRole("region", { name: "Mail", exact: true }).getByRole("button", { name: /Intro call this week\?/ }).click()
    await me.page.getByRole("article", { name: /^Marcus Bell/ }).getByText(/Happy to send an invite/).waitFor()
    assert.equal(await me.page.locator("[data-shell]").getAttribute("data-shell"), "mail")
    await me.go("Contacts")
    await page.getByRole("heading", { name: "Marcus Bell" }).waitFor()
    await page.getByRole("button", { name: "Email", exact: true }).click()
    const card = me.page.getByRole("dialog")
    await card.getByTitle("marcus@northwindlabs.io", { exact: true }).waitFor()
    assert.equal(await card.getByRole("button", { name: /^Remove / }).count(), 1)
    assert.equal(await me.page.locator("[data-shell]").getAttribute("data-shell"), "mail")
    assert.deepEqual(me.errors, [])
  } finally { await me?.close(); await today.stop() }
})

test("switched off, Home opens clean, refuses politely, and still answers", async () => {
  assert.ok((await change({ op: "issue.create", issue: { title: "Kept while switched off" } })).made)
  rig.model.thinks = 5_000
  assert.ok((await change({ op: "thread.create", title: "Caught halfway", text: "What's on my calendar tomorrow?" })).made)
  const { dir } = rig
  await rig.stop()
  await start({ dir })
  for (const one of ["mail.v1", "core.v1"]) assert.ok(!rig.mac.features.includes(one), one)
  assert.equal((await rig.mac.ask({ type: "core.get", query: { op: "open" } })).type, "error")
  const me = await person(rig)
  try {
    await me.sees("Design review", 20_000)
    for (const place of ["Chat", "Calendar", "Bots", "Contacts", "Tasks", "Inbox", "Activity", "Devices", "Home"]) { await me.go(place); await settle(400); assert.ok((await me.page.getByRole("main").innerText()).trim(), place + " is empty") }
    await me.go("Chat")
    assert.match((await me.ask("What's on my calendar tomorrow?")).text, /Lunch with Jordan/)
    assert.deepEqual(me.errors, [])
  } finally { await me.close() }
})

test("switched on again, nothing he made is lost", async () => {
  const { dir } = rig
  await rig.stop()
  await start({ dir, next: true })
  const open = () => rig.mac.ask({ type: "core.get", query: { op: "open" } })
  assert.match(JSON.stringify(await open()), /Kept while switched off/)
  const thread = async () => (await open()).changes.find(({ kind, object }) => kind === "thread" && object.title === "Caught halfway")?.object
  for (let tries = 0; (await thread())?.state !== "done" && tries < 40; tries++) await settle(500)
  assert.match((await thread()).preview, /Lunch with Jordan/)
  assert.ok(await find("Can you cover standup?"))
})

test("an email he pressed Send on still goes when Mail is switched off before it left", async () => {
  const { id } = await find("Contract redlines, need your OK")
  await reply(id, "One more thing.", 5_000)
  const { dir } = rig
  await rig.stop()
  await start({ dir })
  assert.ok(await went("One more thing.", 15_000), "it never left and nothing says so")
})

test("six tasks at once all finish, and Chat still answers while they work", { todo: "jarvis-keys allows a Mac four model calls at once: the fifth task fails, and Chat says an error on Remy's side stopped it" }, async () => {
  await rig.stop()
  await start({ next: true, keysVars: {} })
  rig.model.thinks = 12_000
  rig.model.override = (body) => body.stream ? "Finished." : undefined
  const tasks = []
  for (let n = 1; n <= 6; n++) tasks.push((await change({ op: "thread.create", title: "Task " + n, text: "Do task number " + n })).made)
  const me = await person(rig)
  try {
    await me.go("Chat")
    const { text } = await me.ask("Say when you're finished", { wait: 60_000 })
    const states = async () => (await rig.mac.ask({ type: "core.get", query: { op: "open" } })).changes.filter(({ kind, object }) => kind === "thread" && tasks.includes(object.id)).map(({ object }) => object.state)
    for (let tries = 0; !(await states()).every((state) => ["done", "failed"].includes(state)) && tries < 60; tries++) await settle(500)
    assert.deepEqual({ chat: text, tasks: await states() }, { chat: "Finished.", tasks: Array(6).fill("done") })
  } finally { await me.close() }
})
