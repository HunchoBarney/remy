import assert from "node:assert/strict"
import { after, before, test } from "node:test"
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"

/** Gmail quotes the newest message in every reply, so one he writes himself waits too while there's a message he hasn't seen: in Mail, on Home's cards and in Chat. */
const until = async (what, look, ms = 20_000) => { for (const end = Date.now() + ms; Date.now() < end;) { const found = await look(); if (found) return found; await new Promise((done) => setTimeout(done, 100)) } assert.fail(what) }
const keysVars = { RESPONSES_IN_FLIGHT_PER_INSTALL: "64", RESPONSES_PER_MINUTE: "600" }
const DANA = "Dana Wu <dana@acme.co>", CONTRACT = "Contract redlines, need your OK"
const JORDAN = "Jordan Lee <jordan.lee@gmail.com>", PRIYA = "Priya Shah <priya@acme.co>"
const threadOf = (rig, sender, subject) => rig.services.world.gmail.all.find((one) => one.sender === sender && (!subject || one.subject === subject)).threadId

const traceHome = (rig, mode, start, next) => {
  const seen = (ids) => ids?.includes(next.messageId)
  const frames = rig.mac.pageFrames.slice(start).map(({ message }) => message)
  const submitted = frames.filter((m) => m.type === "feed.submit")
  const trace = []
  for (const m of frames) {
    if (m.type === "mail.draft.save" || m.type === "mail.draft") trace.push([m.type, !!m.version, !!m.changed])
    if (m.type === "feed.detail") trace.push(m.item?.seen ? ["detail", seen(m.item.seen)] : ["load", !!m.fresh])
    if (m.type === "feed" && m.items) trace.push(["list", ...[m.items, m.mail].map(list => list?.some(x => x.id.endsWith(":" + next.messageId)))])
    if (m.type === "feed.review") trace.push(m.review ? ["review", m.review.messages.some(x => x.text.includes(next.body)), submitted.some(s => s.replies[0].ticket === m.review.ticket)] : ["prepare", seen(m.reply?.seen)])
    if (m.type === "feed.submit") trace.push(["press", seen(m.replies[0].seen)])
    if (m.type === "feed" && submitted.some(s => s.id === m.id)) trace.push(["receipt", m.sent?.length, seen(m.failed?.[0]?.newer?.seen)])
  }
  console.log("Home order", mode, JSON.stringify(trace), "outbox", rig.services.outbox.length, "quotes new", rig.services.outbox[0]?.quoted === next.body)
}

test("in Mail and on Home", async (t) => {
  const rig = await startRig({ connected: ["gmail", "googlecalendar"], next: true, keysVars })
  const me = await person(rig, { width: 1263, height: 686, dark: true })
  t.after(async () => { await me.close(); await rig.stop() })
  me.page.setDefaultTimeout(15_000)
  const { outbox } = rig.services
  const replies = () => rig.services.calls.filter(({ tool }) => tool === "GMAIL_REPLY_TO_THREAD").length
  const reading = () => me.page.locator("[data-mail-reader]")
  const show = async (subject) => {
    await me.go("Mail")
    await me.page.locator("[aria-label=Conversations] [role=listitem]").filter({ hasText: subject }).first().click()
  }
  const comesBackHeld = async (subject, words) => {
    const before = outbox.length
    await me.reopen()
    me.page.setDefaultTimeout(15_000)
    await show(subject)
    await reading().getByText(/Priya Shah wrote after you opened this/).first().waitFor({ timeout: 40_000 })
    await reading().getByText(words).first().waitFor()
    await new Promise((done) => setTimeout(done, 15_000))
    assert.equal(outbox.length, before, "it went by itself after the window opened again")
  }

  await t.test("a reply in Mail waits with his words, shows who wrote and what, and one more press sends it", async () => {
    const HIS = "We are in, see you at seven.", NEW = "Wait, please keep PELICAN between us."
    await me.go("Mail")
    await me.page.locator("[aria-label=Conversations] [role=listitem]").filter({ hasText: "Jordan Lee" }).first().click()
    const reader = me.page.locator("[data-mail-reader]")
    await reader.getByRole("button", { name: "Reply", exact: true }).first().click()
    const box = reader.locator("[data-mail-writer] textarea")
    await box.fill(HIS)
    rig.services.hush = true
    rig.services.deliver({ from: PRIYA, subject: "Re: Dinner Saturday?", body: NEW, thread: threadOf(rig, JORDAN) })
    await reader.locator("[data-mail-writer]").getByRole("button", { name: /^Send/ }).first().click()
    const why = reader.getByText(/Priya Shah wrote after you opened this/)
    await why.first().waitFor({ timeout: 30_000 })
    await reader.getByText(NEW).first().waitFor()
    await me.shot("mail-held")
    assert.deepEqual(outbox, [])
    assert.ok((await reader.innerText()).includes(HIS) || await box.inputValue() === HIS, "his words are gone")
    await comesBackHeld("Dinner Saturday?", HIS)
    await me.shot("mail-held-reopened")
    await reading().getByRole("button", { name: "Review reply", exact: true }).first().click()
    await reading().locator("[data-mail-writer]").getByRole("button", { name: /^Send/ }).first().click()
    await until("the second press sent nothing", () => outbox.length, 30_000)
    await me.shot("mail-sent")
    assert.deepEqual(outbox.map(({ to, body, quoted }) => [to, body, quoted]), [["jordan.lee@gmail.com", HIS, NEW]])
    assert.equal(replies(), 1)
  })

  await t.test("a reply whose window closes right after Send comes back held, and goes on his next press", async () => {
    outbox.length = 0
    const HIS = "Go ahead without me.", NEW = "Sorry, make it eight."
    await show("Dinner Saturday?")
    await reading().getByRole("button", { name: "Reply", exact: true }).first().click()
    await reading().locator("[data-mail-writer] textarea").fill(HIS)
    rig.services.deliver({ from: PRIYA, subject: "Re: Dinner Saturday?", body: NEW, thread: threadOf(rig, JORDAN) })
    await reading().locator("[data-mail-writer]").getByRole("button", { name: /^Send/ }).first().click()
    await comesBackHeld("Dinner Saturday?", HIS)
    await reading().getByText(NEW).first().waitFor()
    await reading().getByRole("button", { name: "Review reply", exact: true }).first().click()
    await reading().locator("[data-mail-writer]").getByRole("button", { name: /^Send/ }).first().click()
    await until("his next press sent nothing", () => outbox.length, 30_000)
    assert.deepEqual(outbox.map(({ body, quoted }) => [body, quoted]), [[HIS, NEW]])
  })

  await t.test("a reply on a Home card waits the same way, with the new message on the same card", async (step) => {
    const start = rig.mac.pageFrames.length
    outbox.length = 0
    const HIS = "Fine with me, go ahead.", NEW = "Hold on, the exit is now 90 days."
    await me.go("Home")
    await me.page.getByRole("navigation", { name: "Home" }).getByRole("button", { name: /^Needs you/ }).click()
    await me.page.getByRole("button", { name: /^Dana Wu: Contract/ }).first().click()
    const dialog = me.page.getByRole("dialog")
    await dialog.getByText("send it for signature today").waitFor()
    const box = dialog.getByRole("textbox").first()
    await box.fill(HIS)
    const next = rig.services.deliver({ from: DANA, subject: "Re: " + CONTRACT, body: NEW, thread: threadOf(rig, DANA, CONTRACT) })
    step.after(() => traceHome(rig, "original", start, next))
    await dialog.getByRole("button", { name: /^Send/ }).first().click()
    await dialog.getByText(/Dana Wu wrote after you opened this, so nothing was sent/).waitFor()
    await dialog.getByText(NEW).first().waitFor()
    await me.shot("home-held")
    assert.deepEqual([outbox, await box.inputValue()], [[], HIS])
    await new Promise((done) => setTimeout(done, 3_000))
    assert.equal(await box.inputValue(), HIS, "his words left with the card")
    assert.equal(replies(), 2, "Home tried to send without the second press")
    await dialog.getByRole("button", { name: /^Send/ }).first().click()
    await until("the second press sent nothing", () => outbox.length)
    assert.deepEqual(outbox.map(({ to, body, quoted }) => [to, body, quoted]), [["dana@acme.co", HIS, NEW]])
    await until("Dana is still waiting", async () => !(await me.page.getByRole("button", { name: /^Dana Wu: .*Contract/ }).count()))
    await me.shot("home-sent")
    assert.equal(replies(), 3)
  })
  assert.deepEqual(me.errors, [])
})

for (const mode of ["read", "saved", "old"]) test("Home review order: " + mode, async (t) => {
  const rig = await startRig({ connected: ["gmail", "googlecalendar"], next: true, keysVars })
  const { mac } = rig
  const receive = mac.receive.bind(mac)
  const reads = []
  if (mode === "read") mac.receive = (m) => m.type === "feed.detail" ? reads.push(m) : receive(m)
  const me = await person(rig, { width: 1263, height: 686, dark: true })
  t.after(async () => { await me.close(); await rig.stop() })
  me.page.setDefaultTimeout(15_000)
  const start = mac.pageFrames.length
  const HIS = "Fine with me, go ahead.", NEW = "Hold on, the exit is now 90 days."
  await me.go("Home")
  await me.page.getByRole("navigation", { name: "Home" }).getByRole("button", { name: /^Needs you/ }).click()
  await me.page.getByRole("button", { name: /^Dana Wu: Contract/ }).first().click()
  const dialog = me.page.getByRole("dialog")
  await dialog.getByText("send it for signature today").waitFor()
  const box = dialog.getByRole("textbox").first()
  await box.fill(HIS)
  const review = dialog.getByRole("region", { name: "Gmail reply review" })
  const frames = () => mac.pageFrames.slice(start).map(({ message }) => message)
  if (mode === "old") await review.getByText("send it for signature today").waitFor()
  const next = rig.services.deliver({ from: DANA, subject: "Re: " + CONTRACT, body: NEW, thread: threadOf(rig, DANA, CONTRACT) })
  t.after(() => traceHome(rig, mode, start, next))
  mac.receive = receive
  for (const read of reads) receive(read)
  if (mode === "saved") {
    const save = await until("missing draft save", () => frames().find(m => m.type === "mail.draft.save"))
    await until("missing draft receipt", () => frames().find(m => m.id === save.id && m.type === "mail.draft"))
    await mac.ask({ type: "feed.get", mail: true, contacts: true })
  }
  if (mode !== "old") {
    await until("missing newer detail", () => frames().some(m => m.type === "feed.detail" && m.item?.seen?.includes(next.messageId)))
    await review.getByText(NEW).first().waitFor()
  }
  await dialog.getByRole("button", { name: /^Send/ }).first().click()
  await dialog.getByText(/Dana Wu wrote after you opened this, so nothing was sent/).waitFor()
  assert.deepEqual([rig.services.outbox, await box.inputValue()], [[], HIS])
})

for (const via of ["tapping yes", "typing yes"]) test("in Chat, " + via, async (t) => {
  const rig = await startRig({ connected: ["gmail"], keysVars })
  const me = await person(rig, { width: 1263, height: 686, dark: true })
  t.after(async () => { await me.close(); await rig.stop() })
  const { outbox } = rig.services
  const NEW = "Wait, please keep PELICAN between us."
  const cards = () => rig.mac.frames.filter(({ message }) => message.type === "confirm").map(({ message }) => message)
  await me.go("Chat")
  await me.ask("Reply to Jordan saying we are in")
  await until("he wasn't asked", () => cards().length)
  rig.services.deliver({ from: PRIYA, subject: "Re: Dinner Saturday?", body: NEW, thread: threadOf(rig, JORDAN) })
  const yes = () => via === "typing yes" ? me.ask("Yes") : rig.mac.write({ type: "confirm.answer", id: cards().at(-1).id, yes: true, source: "tap" })
  await me.shot("chat-asked")
  await yes()
  await until("he wasn't asked again", () => cards().length === 2)
  await me.sees(/Priya Shah wrote after you were asked, so nothing was sent/)
  await me.sees(/PELICAN/)
  await me.shot("chat-held")
  assert.deepEqual(outbox, [])
  await yes()
  await until("the second yes sent nothing", () => outbox.length)
  await me.shot("chat-sent")
  assert.deepEqual(outbox.map(({ to, quoted }) => [to, quoted]), [["jordan.lee@gmail.com", NEW]])
  assert.equal(cards().length, 2)
  assert.deepEqual(me.errors, [])
})
