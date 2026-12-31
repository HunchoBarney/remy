import assert from "node:assert/strict"
import { after, before, test } from "node:test"
import { makeModel } from "../lib/model.mjs"
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"

let rig, me
before(async () => {
  rig = await startRig({ connected: ["gmail", "googlecalendar", "slack", "linear", "github"] })
  me = await person(rig)
  me.page.setDefaultTimeout(8_000)
  await me.go("Inbox")
  await me.sees("Contract redlines, need your OK", 20_000)
})
after(async () => { await me?.close(); await rig?.stop() })
const settle = (ms) => new Promise((done) => setTimeout(done, ms))

test("someone who needs an answer comes before someone who only shared photos", async () => {
  const text = await me.text()
  assert.ok(text.indexOf("Contract redlines, need your OK") >= 0)
  assert.ok(text.indexOf("Contract redlines, need your OK") < text.indexOf("Photos from Tahoe"))
})

test("opening an email shows all of it", async () => {
  await me.page.getByRole("button", { name: /^Dana Wu: Contract/ }).first().click()
  await me.sees(/a 60 day exit/)
  await me.page.keyboard.press("Escape")
})

test("someone who needs an answer comes before someone who only shared photos", async () => {
  const text = await me.text()
  assert.ok(text.indexOf("Contract redlines, need your OK") >= 0)
  assert.ok(text.indexOf("Contract redlines, need your OK") < text.indexOf("Photos from Tahoe"))
})

test("an email that asks for an answer can be answered where it is read", async () => {
  await me.page.getByRole("button", { name: /^Dana Wu: Contract/ }).first().click()
  try {
    const card = me.page.getByRole("dialog")
    await card.getByRole("textbox").first().fill("Both changes are fine, please send it.", { timeout: 4_000 })
    await card.getByRole("button", { name: /^Send/ }).first().click()
    await settle(2_000)
    assert.deepEqual(rig.services.outbox.map(({ to }) => to), ["dana@acme.co"])
  } finally { await me.page.keyboard.press("Escape") }
})

test("people in Slack are shown by name, never by id", async () => {
  assert.doesNotMatch(await me.text(), /\bU0[A-Z0-9]+\b/)
})

test("Home lists the trip, the bill and the appointment found in his mail, soonest first", async () => {
  await me.go("Home")
  const coming = me.page.getByRole("region", { name: "Coming up" })
  await coming.waitFor({ timeout: 30_000 })
  const text = await coming.innerText()
  const at = ["Amari", "PG&E", "Seattle"].map((one) => text.indexOf(one))
  assert.ok(at.every((one, n) => one >= 0 && one > (at[n - 1] ?? -1)), text)
  await coming.getByRole("button", { name: /Seattle/ }).click()
  await coming.getByText("Check-in reminder").waitFor()
  await me.go("Inbox")
})

test("one tap says a shared photo doesn't need him, and Undo brings it back", async () => {
  const photos = me.page.getByRole("button", { name: /^[^:]+: Photos from Tahoe/ })
  await photos.first().waitFor()
  const row = me.page.locator("[data-press-row]").filter({ hasText: "Photos from Tahoe" }).first()
  await row.hover()
  await row.getByRole("button", { name: "Doesn't need me" }).click()
  await me.sees("Moved out of Needs you")
  await photos.first().waitFor({ state: "detached" })
  await me.page.getByRole("button", { name: "Undo" }).first().click()
  await photos.first().waitFor()
})

test("an invite accepted in the Inbox is accepted in the calendar", async () => {
  await me.go("Inbox")
  const row = me.page.locator("[data-item]").filter({ hasText: "All hands" })
  await row.waitFor()
  assert.match(await row.innerText(), /[A-Z][a-z]{2} \d{1,2}, 12:30.*1:00.PM/)
  await row.hover()
  await row.getByRole("button", { name: "Accept" }).click()
  await row.waitFor({ state: "detached", timeout: 2_000 })
  await me.sees("Accepted “All hands”")
  assert.equal(await me.page.getByRole("button", { name: "Allow" }).count(), 0)
  const mine = () => rig.services.world.events.filter(({ organizerSelf, attendees }) => !organizerSelf && attendees.some(({ self, responseStatus }) => self && responseStatus === "accepted")).map(({ summary }) => summary)
  for (let tries = 0; !mine().includes("All hands") && tries < 50; tries++) await settle(100)
  assert.ok(mine().includes("All hands"))
})

test("an accepted invite leaves the Inbox", async () => {
  await me.page.getByRole("button", { name: /^events@acme\.co: All hands/ }).first().waitFor({ state: "detached", timeout: 10_000 })
})

test("search finds an email", async () => {
  await me.page.getByRole("button", { name: /^Search/ }).first().click()
  try {
    await me.page.getByPlaceholder("Search or ask Remy…").fill("seattle")
    await me.page.getByRole("dialog").getByText(/Your trip to Seattle/).first().waitFor({ timeout: 5_000 })
  } finally { await me.page.keyboard.press("Escape"); await me.page.keyboard.press("Escape") }
})

test("search finds an old email, and it opens in full with a reply box", async () => {
  await me.page.getByRole("button", { name: /^Search/ }).first().click()
  try {
    await me.page.getByPlaceholder("Search or ask Remy…").fill("truckee")
    await me.page.getByRole("option", { name: /Cabin keys/ }).click({ timeout: 5_000 })
    const card = me.page.getByRole("dialog")
    await card.getByText(/bring firewood/).first().waitFor()
    await card.getByRole("textbox").first().waitFor()
  } finally { await me.page.keyboard.press("Escape"); await me.page.keyboard.press("Escape") }
})

test("an email answered through Chat leaves the Inbox", async () => {
  const row = me.page.getByRole("button", { name: /^Jordan Lee: Dinner/ }).first()
  await row.waitFor()
  await me.go("Chat")
  await me.ask("Reply to Jordan saying We are in, book it")
  await me.ask("yes")
  assert.match(rig.services.outbox.at(-1)?.to ?? "", /jordan\.lee@gmail\.com/)
  await me.go("Inbox")
  await me.sees("Waiting on you")
  await row.waitFor({ state: "detached", timeout: 15_000 })
})

test("Activity says what Remy did without internal ids", async () => {
  await me.go("Activity")
  await me.sees(/Sent a reply to jordan\.lee@gmail\.com/)
  assert.doesNotMatch(await me.page.getByRole("main").innerText(), /thread id|[0-9a-f]{16}/)
})

const boardCallSubject = "Can you join the board call at 4 tomorrow to review the deck?"
let boardCallId, savedRowId

test("the scripted mail reader expects a reply to the board call", async () => {
  const [, response] = await makeModel({ thinks: 0 }).respond({
    text: { format: { name: "mail_intents" } },
    input: JSON.stringify([{ n: 0, subject: boardCallSubject, can_reply: true }]),
  })
  const { emails } = JSON.parse(response.output[0].content[0].text)
  assert.equal(emails[0].reply_expected, true)
})

async function seeBoardCall(from, timeout) {
  const deadline = Date.now() + timeout
  const matches = id => id.endsWith(":" + boardCallId)
  const latest = () => rig.mac.pageFrames.findLast(({ to, message }, index) =>
    index >= from && to === "page" && message.type === "feed" && (Array.isArray(message.items) || message.no_reply?.some(matches)))
  while (Date.now() < deadline) {
    const frame = latest()
    const feed = frame?.message
    const item = feed?.items?.find(item => item.app === "gmail" && matches(item.id) && item.title === boardCallSubject)
    if (item?.connection_key && !feed.reading?.includes("gmail") && !feed.partial?.includes("gmail") &&
        feed.checks?.some(check => check.slug === "gmail" && check.key === item.connection_key && check.status === "ok")) {
      const row = me.page.locator(`[data-item="${item.id}"]`)
      const shown = await row.getByText(boardCallSubject, { exact: true }).filter({ visible: true }).evaluateAll((titles, { id, at, subject }) => {
        const snapshot = JSON.parse(localStorage.getItem("remy.home.snapshot"))
        return titles.some(title => !title.closest("[inert]")) && snapshot?.key === window.remyHomeKey &&
          snapshot?.feed?.at >= Math.max(at, performance.timeOrigin) && !snapshot.feed.partial.includes("gmail") &&
          snapshot.feed.items.some(item => item.app === "gmail" && item.id === id && item.title === subject)
      }, { id: item.id, at: frame.at, subject: boardCallSubject })
      if (shown && frame === latest() && Date.now() <= deadline) return item.id
    }
    await settle(50)
  }
  assert.fail("Expected the saved board call in a completed Gmail feed and a visible Inbox row")
}

test("a new email shows up within a minute", async () => {
  await me.go("Inbox")
  const from = rig.mac.pageFrames.length
  boardCallId = rig.services.deliver({ from: "Priya Shah <priya.shah@acme.co>", subject: boardCallSubject, body: "Sam, can you join? I need a yes or no today.\n\nPriya" }).messageId
  savedRowId = await seeBoardCall(from, 60_000)
})

test("a new email is there after quitting and opening Remy again", async () => {
  await rig.restart()
  const from = rig.mac.pageFrames.length
  await me.reopen()
  await me.go("Inbox")
  assert.equal(await seeBoardCall(from, 15_000), savedRowId)
})

test("nothing in the page broke", () => assert.deepEqual(me.errors, []))
