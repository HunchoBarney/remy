import assert from "node:assert/strict"
import { after, before, test } from "node:test"
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"

/** A reply lives in one place: what he saves in Mail is what Home offers, and what Home sends is in Mail. */
const settle = (ms) => new Promise((done) => setTimeout(done, ms))
const until = async (ready, ms = 20_000) => { for (const end = Date.now() + ms; !(await ready()) && Date.now() < end;) await settle(100) }
const OLD = "Both changes are fine with me, please send it for signature"
const NEW = "Please hold off. I can't agree to the 60 day exit."
const LAST = "Please hold off until I've spoken to legal on Monday."

let rig, me
before(async () => {
  rig = await startRig({ connected: ["gmail", "googlecalendar", "linear"], next: true, keysVars: { RESPONSES_IN_FLIGHT_PER_INSTALL: "64", RESPONSES_PER_MINUTE: "600" } })
  me = await person(rig, { width: 1440, height: 900 })
  me.page.setDefaultTimeout(15_000)
})
after(async () => { await me?.close(); await rig?.stop() })

const needsYou = async () => {
  await me.go("Home")
  await me.page.getByRole("navigation", { name: "Home" }).getByRole("button", { name: /^Needs you/ }).click()
}
const card = async (who) => {
  await needsYou()
  await me.page.getByRole("button", { name: who }).first().click()
  const dialog = me.page.getByRole("dialog")
  await dialog.getByRole("textbox").first().waitFor()
  return dialog
}
const openInMail = async (subject) => {
  await me.go("Mail")
  await me.page.locator("[aria-label=Conversations] [role=listitem]").filter({ hasText: subject }).first().click()
  const reader = me.page.locator("[data-mail-reader]")
  await reader.getByRole("heading", { name: subject }).waitFor()
  return reader
}

test("Home offers the reply he saved in Mail, not the one Remy wrote before it", async () => {
  await me.go("Home")
  await me.sees(/Dana/, 60_000)
  await card(/^Dana Wu: Contract/)
  const offered = me.page.getByRole("dialog").getByRole("textbox").first()
  const ask = me.page.getByRole("dialog").getByRole("button", { name: "Draft", exact: true })
  await until(async () => await offered.inputValue() || await ask.count())
  if (!(await offered.inputValue())) await ask.click()
  await until(async () => (await offered.inputValue()).includes(OLD))
  assert.match(await offered.inputValue(), new RegExp(OLD))
  await me.page.keyboard.press("Escape")
  const reader = await openInMail("Contract redlines, need your OK")
  await reader.getByRole("button", { name: "Draft reply" }).click()
  const box = reader.locator("[data-mail-writer] textarea")
  await box.waitFor()
  await until(() => box.inputValue())
  await box.fill(NEW)
  await me.sees("Draft saved")
  const dialog = await card(/^Dana Wu: Contract/)
  await until(async () => await offered.inputValue() === NEW)
  await me.shot("home-after-mail-edit")
  assert.equal(await offered.inputValue(), NEW)
  assert.equal((await dialog.innerText()).split(NEW).length - 1, 0, "the unsent draft is listed as a message")
  await me.page.keyboard.press("Escape")
})

test("a reply begun on Home goes on in Mail, and only what he last wrote goes", async () => {
  const dialog = await card(/^Dana Wu: Contract/)
  const offered = dialog.getByRole("textbox").first()
  await offered.fill("Fine, go ahead")
  await me.page.keyboard.press("Escape")
  const reader = await openInMail("Contract redlines, need your OK")
  const writer = reader.locator("[data-mail-writer] textarea")
  assert.equal(await writer.inputValue(), "Fine, go ahead")
  await writer.fill(LAST)
  await me.sees("Draft saved")
  await card(/^Dana Wu: Contract/)
  await me.shot("home-has-what-mail-has")
  assert.equal(await offered.inputValue(), LAST)
  assert.equal(await dialog.getByRole("button", { name: "Use Mail’s" }).count(), 0, "he is asked to pick between two copies of one reply")
  await dialog.getByRole("button", { name: /^Send/ }).click()
  await dialog.waitFor({ state: "detached" })
  assert.deepEqual(rig.services.outbox.map(({ body }) => body), [LAST])
  const drafts = () => rig.services.world.gmail.all.filter(({ labelIds }) => labelIds.includes("DRAFT")).length
  await until(() => drafts() === 0)
  assert.equal(drafts(), 0, "the draft he sent is still in Gmail")
  await openInMail("Contract redlines, need your OK")
  await until(async () => (await reader.innerText()).includes(LAST))
  await me.shot("mail-after-home-sent-its-draft")
  assert.equal((await reader.innerText()).split(LAST).length - 1, 1)
  assert.equal(await reader.locator("[data-mail-writer] textarea").count(), 0, "the reply he sent is still open to send again")
})

test("a reply sent from Home is in the conversation he already had open in Mail", async () => {
  let reader = await openInMail("Dinner")
  const dialog = await card(/^Jordan Lee: Dinner/)
  await dialog.getByRole("textbox").first().fill("We are in, book it.")
  await dialog.getByRole("button", { name: /^Send/ }).click()
  await dialog.waitFor({ state: "detached" })
  reader = await openInMail("Dinner")
  await until(async () => (await reader.innerText()).includes("We are in, book it."))
  await me.shot("mail-after-home-reply")
  assert.match(await reader.innerText(), /We are in, book it\./)
})

test("at his window's size Home reads from the ask box to what Remy did, with his day on the right and Remy's face once", async () => {
  const own = await person(rig, { width: 1263, height: 686, dark: true })
  try {
    // The sidebar says these names from the start, so wait for the page's own.
    for (const name of ["Needs you", "Mail", "What Remy did"]) await own.page.locator(`.day-work section[aria-label="${name}"]`).waitFor({ timeout: 60_000 })
    await own.page.locator(".day-todos li").first().waitFor({ timeout: 30_000 })
    await own.page.getByRole("region", { name: "Today" }).getByText("Design review").waitFor({ state: "attached", timeout: 30_000 })
    await own.shot("home-day-right")
    const seen = await own.page.evaluate(() => {
      const at = (what) => document.querySelector(what).getBoundingClientRect()
      const work = at(".day-work"), day = at("[aria-label='Your day']"), hours = document.querySelector("[aria-label=Today]")
      const now = hours.querySelector(".bg-coral").getBoundingClientRect(), shown = hours.getBoundingClientRect()
      return {
        beside: day.left >= work.right - 1 && day.right <= innerWidth,
        cut: [...document.querySelectorAll(".day-date, .day-conditions, .day-todos li, .day-ask")].filter((part) => { const box = part.getBoundingClientRect(); return box.bottom > innerHeight || box.right > innerWidth }).map((part) => part.textContent),
        now: now.top >= shown.top && now.bottom <= shown.bottom,
        sections: [...document.querySelectorAll(".day-work section[aria-label]")].map((part) => part.getAttribute("aria-label")).filter((name) => ["Needs you", "Mail", "Coming up", "Waiting on", "What Remy did"].includes(name)),
        faces: [...document.querySelectorAll("svg path[fill='#E85262']")].map((part) => part.closest("button")?.textContent.trim()),
      }
    })
    const order = ["Needs you", "Mail", "Coming up", "Waiting on", "What Remy did"]
    assert.deepEqual(seen, { beside: true, cut: [], now: true, sections: order.filter((name) => seen.sections.includes(name)), faces: ["Ask Remy"] })
    for (const name of ["Needs you", "Mail", "What Remy did"]) assert.ok(seen.sections.includes(name), name + " is missing")
    assert.deepEqual(own.errors, [])
  } finally { await own.close() }
})

test("at his window's size every drafted reply can be read with Send and Cancel in view", async () => {
  const more = await startRig({ connected: ["gmail", "googlecalendar", "linear", "github", "slack"], next: true, keysVars: { RESPONSES_IN_FLIGHT_PER_INSTALL: "64", RESPONSES_PER_MINUTE: "600" } })
  let own
  try {
    own = await person(more, { width: 1263, height: 686, dark: true })
    const dialog = own.page.getByRole("dialog", { name: "Review drafts" }), written = dialog.getByRole("textbox")
    // The card keeps the replies it opened with, so open it again until there are four.
    await until(async () => {
      if (await dialog.count()) {
        await dialog.getByRole("button", { name: "Cancel" }).click()
        await dialog.waitFor({ state: "detached" })
      }
      await own.page.getByRole("button", { name: /^(Draft \d+ replies|Review drafts)$/ }).click({ timeout: 20_000 })
      await dialog.waitFor()
      return await dialog.getByRole("listitem").count() >= 4
    }, 60_000)
    await until(async () => await written.count() >= 4)
    assert.ok(await written.count() >= 4, "fewer than four replies to go over")
    /** Whether the button's middle and bottom edge are on the window and in the card's foot, with nothing scrolled to reach it. Send takes no press until every reply is written. */
    const inView = (name) => dialog.getByRole("button", { name }).evaluate((el) => {
      const { left, top, width, bottom } = el.getBoundingClientRect(), foot = el.closest("[data-slot=dialog-footer]")
      return [(top + bottom) / 2, bottom - 2].every((y) => foot.contains(document.elementFromPoint(left + width / 2, y)))
    })
    // The card moves as it opens.
    await until(() => inView("Cancel"), 2_000)
    for (const name of [/^Send/, "Cancel"]) assert.equal(await inView(name), true, String(name))
    await written.last().scrollIntoViewIfNeeded()
    for (const name of [/^Send/, "Cancel"]) assert.equal(await inView(name), true, name + " beside the last reply")
    const send = dialog.getByRole("button", { name: /^Send/ })
    await until(() => send.isEnabled(), 60_000)
    assert.equal(await send.isEnabled(), true, "a reply was never written")
    assert.deepEqual(own.errors, [])
  } finally { await own?.close(); await more.stop() }
})

test("a search-only reply with Mail open waits for Send anyway and keeps its composer", async () => {
  await me.go("Mail")
  await me.page.locator("[aria-label=Conversations] [role=listitem]").first().waitFor()
  await me.go("Home")
  const subject = "Cinnabar bicycle", text = "Friday is fine."
  const question = rig.services.deliver({ from: "Dana Wu <dana@acme.co>", subject, body: "Can I borrow the bicycle on Friday?" })
  question.at -= 45 * 86_400_000
  question.messageTimestamp = new Date(question.at).toISOString()
  const frames = (type, to = "mac") => rig.mac.pageFrames.filter((frame) => frame.to === to && frame.message.type === type).map((frame) => frame.message)
  const dialog = me.page.getByRole("dialog")
  const find = async () => {
    const start = frames("feed.detail", "page").length
    await me.page.keyboard.press("Meta+k")
    await me.page.locator("[cmdk-input]").fill("Cinnabar")
    await me.page.locator("[cmdk-item]").filter({ hasText: subject }).click()
    await dialog.getByRole("textbox").first().waitFor()
    await until(() => frames("feed.detail", "page").slice(start).some((frame) => frame.item?.title === subject))
    assert.ok(frames("feed.detail", "page").slice(start).some((frame) => frame.item?.title === subject))
  }
  await find()
  const row = frames("feed.found", "page").at(-1).items.find((one) => one.title === subject)
  assert.ok(row?.conversation)
  assert.ok(!frames("feed", "page").some((frame) => [...frame.items ?? [], ...frame.mail ?? []].some((one) => one.id === row.id)))
  const commits = () => frames("feed.commit").filter((frame) => frame.replies[0]?.item === row.id)
  const deliveries = () => rig.services.outbox.filter((mail) => mail.body === text)
  const clear = rig.fault("GMAIL_REPLY_TO_THREAD", { status: 503, times: 1 })
  await dialog.getByRole("textbox").first().fill(text)
  await dialog.getByRole("button", { name: "Send", exact: true }).click()
  await dialog.getByRole("button", { name: "Send anyway" }).waitFor()
  clear()
  const [first] = commits()
  const [{ key, retry }] = first.replies
  assert.ok(key && !retry)
  assert.equal(frames("mail.draft.save").filter(({ compose }) => compose.key === key).length, 0)
  assert.equal(deliveries().length, 0)
  await me.page.keyboard.press("Escape")
  await dialog.waitFor({ state: "detached" })
  await find()
  assert.equal(await dialog.getByRole("textbox").first().inputValue(), text)
  await dialog.getByRole("button", { name: "Check in Gmail" }).waitFor()
  assert.match(await dialog.innerText(), /May have sent/i)
  assert.match(await dialog.innerText(), /two copies/i)
  assert.equal(commits().length, 1)
  await dialog.getByRole("button", { name: "Send anyway" }).click()
  await until(() => commits().length === 2 && frames("feed", "page").some(({ id }) => id === commits()[1].id))
  const [, second] = commits()
  assert.notEqual(first.id, second.id)
  assert.notEqual(first.permit, second.permit)
  assert.deepEqual(second.replies, [{ ...first.replies[0], retry: true }])
  assert.deepEqual(frames("feed", "page").find(({ id }) => id === second.id)?.sent, [row.id])
  await dialog.waitFor({ state: "detached" })
  assert.equal(deliveries().length, 1)
  assert.equal(rig.services.world.gmail.all.filter((mail) => mail.threadId === question.threadId && mail.labelIds.includes("SENT")).length, 1)
})

test("checking an older uncertain reply settles its original key without another delivery", async () => {
  const reader = await openInMail("Dinner")
  const frames = (type, to = "mac") => rig.mac.pageFrames.filter((f) => f.to === to && f.message.type === type).map((f) => f.message)
  const earlier = rig.services.outbox.find((one) => one.body === "We are in, book it.")
  assert.ok(earlier?.threadId)
  await reader.getByText(earlier.body).first().waitFor()
  const dinner = frames("mail.thread", "page").map((f) => f.thread).findLast((t) => t?.id === earlier.threadId)
  assert.ok(dinner?.seen.length)
  const to = dinner.messages.find((m) => !m.labels.includes("SENT") && !m.labels.includes("DRAFT")).from.email
  const mail = { key: "older-dinner", account: dinner.account, thread: dinner.id, to: [to], subject: earlier.subject, text: "See you at seven by the door." }
  const start = rig.mac.pageFrames.length
  await rig.cloud.olderReply(rig.account, mail, Date.now() - 5000)
  const check = reader.getByRole("button", { name: "Check Sent", exact: true })
  await check.waitFor()
  const review = reader.getByRole("button", { name: "Review in Gmail" })
  await review.waitFor()
  const writes = rig.services.outbox.length
  const calls = rig.services.calls.length
  const response = (id) => rig.mac.pageFrames.slice(start).find((f) => f.to === "page" && f.message.id === id)?.message
  const presses = (type) => frames(type).filter((f) => f.compose?.key === mail.key)
  await check.click()
  await until(() => presses("mail.commit").length && response(presses("mail.commit")[0].id))
  const [first] = presses("mail.commit")
  assert.deepEqual(first.compose, mail)
  const unsure = response(first.id)?.items?.find((row) => row.key === mail.key)
  assert.equal(unsure?.state, "unsure")
  assert.deepEqual(unsure?.compose, mail)
  await me.sees(/Couldn’t confirm delivery/)
  await review.waitFor()
  assert.equal(await reader.getByRole("button", { name: /^(Send again|Open)$/ }).count(), 0)
  assert.equal(presses("mail.prepare").length, 1)
  const copy = rig.services.deliver({ from: rig.services.signedIn.email, subject: mail.subject, body: mail.text, thread: dinner.id, labels: ["SENT"] })
  copy.to = to
  await check.click()
  const press = (type) => presses(type)[1]
  await until(() => press("mail.prepare"))
  const ready = press("mail.prepare")
  assert.deepEqual(ready.compose, mail)
  assert.equal(ready.retry, true)
  await until(() => response(ready.id))
  assert.equal(response(ready.id)?.type, "mail.ready")
  await until(() => press("mail.commit") && response(press("mail.commit").id))
  const commit = press("mail.commit")
  assert.deepEqual(commit.compose, mail)
  assert.notEqual(commit.permit, first.permit)
  assert.equal(presses("mail.commit").length, 2)
  assert.equal(commit.permit, response(ready.id).permit)
  assert.equal(response(commit.id)?.items?.find((row) => row.key === mail.key)?.state, "sent")
  await check.waitFor({ state: "detached" })
  const ran = rig.services.calls.slice(calls)
  assert.ok(ran.some((c) => c.tool === "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID" && c.args.message_id === copy.messageId))
  assert.ok(!ran.some((c) => /GMAIL_(SEND|REPLY|DELETE|UPDATE_DRAFT|CREATE_EMAIL_DRAFT)/.test(c.tool)))
  assert.equal(rig.services.outbox.length, writes)
  assert.ok(!rig.mac.pageFrames.slice(start).some((f) => ["mail.outbox.clear", "mail.unsend"].includes(f.message.type)))
})

test("a failed reply needs current words before another press can reach a Mail hold", async () => {
  const reader = await openInMail("Dinner")
  const earlier = rig.services.outbox.find((one) => one.body === "We are in, book it.")
  await reader.getByText(earlier.body).first().waitFor()
  const mac = rig.mac, send = mac.send
  const dinner = mac.pageFrames.findLast((f) => f.to === "page" && f.message.type === "mail.thread" && f.message.thread.id === earlier.threadId).message.thread
  const to = dinner.messages.find((m) => !m.labels.includes("SENT") && !m.labels.includes("DRAFT")).from.email
  const mail = { key: "failed-dinner", account: dinner.account, thread: dinner.id, to: [to], subject: earlier.subject, text: "Please book a table for three.", shown: dinner.seen }
  const changed = { ...mail, text: "Please book a table for five." }
  const start = mac.pageFrames.length, calls = rig.services.calls.length
  const frames = (type, to = "mac") => mac.pageFrames.slice(start).filter((f) => f.to === to && f.message.type === type).map((f) => f.message)
  const check = async () => (await mac.ask({ type: "mail.outbox.item", key: mail.key })).item
  const retry = reader.getByRole("button", { name: "Send again", exact: true })
  let paused
  try {
    await rig.cloud.failedReply(rig.account, mail)
    await reader.getByText(mail.text).waitFor()
    mac.send = function (frame) {
      if (frame.type === "mail.ready" && !paused) { paused = frame; return }
      send.call(this, frame)
    }
    await retry.click()
    await until(() => paused)
    assert.ok(paused?.permit)
    await rig.cloud.failedReply(rig.account, changed, true)
    await until(() => frames("mail.outbox", "page").some((frame) => frame.items.some((row) => row.key === mail.key && row.more)))
    mac.send = send
    mac.send(paused)
    await retry.waitFor()
    assert.equal(frames("mail.commit").length, 0)
    assert.equal(frames("mail.outbox.item").length, 1)
    assert.equal(frames("mail.outbox.item", "page")[0].item.compose.text, changed.text)
    const pushed = () => frames("mail.outbox", "page").filter((frame) => !frame.id).length
    const before = pushed()
    await retry.click()
    await until(() => frames("mail.outbox.item", "page").length >= 2 || frames("mail.outbox", "page").some((frame) => frame.items.some((row) => row.key === mail.key && row.state === "held")))
    const after = await check()
    assert.deepEqual([after.state, after.compose.text, frames("mail.commit").length], ["failed", changed.text, 0])
    assert.equal(pushed(), before)
    await reader.getByText(changed.text).waitFor()
    assert.equal(await reader.getByText(mail.text).count(), 0)
    await retry.click()
    await until(() => frames("mail.outbox", "page").some((frame) => frame.items.some((row) => row.key === mail.key && row.state === "held")))
    const held = await check()
    assert.deepEqual([held.key, held.state, held.compose.text], [mail.key, "held", changed.text])
    const commits = frames("mail.commit")
    assert.equal(commits.length, 1)
    assert.notEqual(commits[0].permit, paused.permit)
    assert.equal(commits[0].compose.text, changed.text)
    assert.equal(frames("mail.outbox.clear").length, 0)
  } finally {
    mac.send = send
    if ((await check())?.state === "held") await mac.ask({ type: "mail.unsend", key: mail.key })
  }
  assert.equal(rig.services.calls.slice(calls).some((c) => /GMAIL_(SEND|REPLY|DELETE|UPDATE_DRAFT|CREATE_EMAIL_DRAFT)/.test(c.tool)), false)
})
