import assert from "node:assert/strict"
import { after, before, beforeEach, test } from "node:test"
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"

/** A conversation has one reply he hasn't sent: what he last wrote is what every place shows and what goes, and one he turned down is gone. */
const settle = (ms) => new Promise((done) => setTimeout(done, ms))
const until = async (what, ready, ms = 20_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await settle(100)) if (await ready()) return
  assert.fail("Never happened: " + what)
}
const size = { width: 1263, height: 686, dark: true }

let rig, me, letDraftsGo, draftsAsked
const open = async () => {
  const window = await person(rig, size)
  window.page.setDefaultTimeout(15_000)
  await window.go("Home")
  await window.sees(/Dana/, 60_000)
  return window
}
before(async () => {
  rig = await startRig({ connected: ["gmail", "googlecalendar", "linear"], next: true, keysVars: { RESPONSES_IN_FLIGHT_PER_INSTALL: "64", RESPONSES_PER_MINUTE: "600" } })
  const { respond } = rig.model, held = new Promise((done) => { letDraftsGo = done })
  rig.model.respond = async (body) => {
    if (body.text?.format?.name === "drafts") { draftsAsked = true; await held }
    return respond(body)
  }
  me = await open()
})
/** One that failed can leave its card open, and the next starts from Home. */
beforeEach(async () => {
  for (let n = 0; n < 3 && await me.page.getByRole("dialog").count(); n++) {
    await me.page.keyboard.press("Escape")
    await settle(500)
  }
})
after(async () => { await me?.close(); await rig?.stop() })

/** Opens someone's card on Home. */
const card = async (who, at = me) => {
  await at.go("Home")
  await at.page.getByRole("navigation", { name: "Home" }).getByRole("button", { name: /^Needs you/ }).click()
  await at.page.getByRole("button", { name: who }).first().click()
  const dialog = at.page.getByRole("dialog")
  await dialog.getByRole("textbox").first().waitFor()
  return dialog
}
const inMail = async (subject, at = me, list = "Inbox") => {
  await at.go("Mail")
  await at.page.getByRole("button", { name: new RegExp("^" + list) }).first().click()
  await at.page.locator("[aria-label=Conversations] [role=listitem]").filter({ hasText: subject }).first().click()
  const reader = at.page.locator("[data-mail-reader]")
  await reader.getByRole("heading", { name: subject }).waitFor()
  return { reader, box: reader.locator("[data-mail-writer] textarea") }
}
const replyIn = async (subject, at = me) => {
  const { reader, box } = await inMail(subject, at, "Needs you")
  await settle(500)
  if (!(await box.count())) await reader.getByRole("button", { name: "Reply", exact: true }).click()
  await box.waitFor()
  return box
}
/** What waits in Gmail and what went, in one conversation, so a journey that failed isn't counted in the next. */
const drafts = (about) => rig.services.world.gmail.all.filter(({ labelIds, subject }) => labelIds.includes("DRAFT") && subject.includes(about)).map(({ body }) => body)
const sent = (about) => rig.services.outbox.filter(({ subject }) => subject?.includes(about)).map(({ body }) => body)

test("a draft of Remy's that comes after he clicked in the box stays out of the words he types", async (t) => {
  t.after(() => letDraftsGo())
  await until("Remy is drafting", () => draftsAsked)
  const dialog = await card(/^Priya Shah/)
  const box = dialog.getByRole("textbox").first()
  await box.click()
  letDraftsGo()
  const remys = () => rig.mac.pageFrames.filter(({ to, message }) => to === "page" && message.type === "feed").flatMap(({ message }) => message.items ?? []).findLast(({ from, draft }) => from?.name === "Priya Shah" && draft)?.draft
  await until("his draft is on Home", remys)
  await settle(500)
  assert.equal(await box.inputValue(), "")
  await dialog.getByRole("button", { name: "Draft", exact: true }).waitFor()
  await me.shot("home-remys-draft-on-offer")
  await me.page.keyboard.type("Slide 7 is next.")
  assert.equal(await box.inputValue(), "Slide 7 is next.")
  await until("Gmail has only his words", () => drafts("Q4 deck").join() === "Slide 7 is next.")
})

test("a reply he rewrote on Home is the one Mail opens and Gmail has", async () => {
  const dialog = await card(/^Jordan Lee: Dinner/)
  await dialog.getByRole("textbox").first().fill("Sorry, we can't make Saturday.")
  await until("Gmail has it", () => drafts("Dinner").includes("Sorry, we can't make Saturday."))
  await me.shot("home-rewritten")
  await me.page.keyboard.press("Escape")
  const box = await replyIn("Dinner")
  assert.equal(await box.inputValue(), "Sorry, we can't make Saturday.")
  await me.shot("mail-after-home-rewrite")
  assert.equal(drafts("Dinner").length, 1)
})

test("what he then writes in Mail is on Home, and goes from there once", async () => {
  const box = await replyIn("Dinner")
  await box.fill("Can we do Sunday?")
  const dialog = await card(/^Jordan Lee: Dinner/)
  assert.equal(await dialog.getByRole("textbox").first().inputValue(), "Can we do Sunday?")
  await dialog.getByRole("button", { name: /^Send/ }).click()
  await until("it goes", () => sent("Dinner").length === 1)
  await until("its draft goes", () => !drafts("Dinner").length)
  assert.deepEqual(sent("Dinner"), ["Can we do Sunday?"])
  const mail = await inMail("Dinner")
  await settle(1_500)
  assert.equal(await mail.box.count(), 0)
})

test("with another reply from a second window he picks once, and the one he turned down is gone everywhere", async () => {
  const other = await open()
  const box = await replyIn("Contract redlines", other)
  const dialog = await card(/^Dana Wu: Contract/)
  await box.fill("No. Please hold off for now.")
  await settle(700)
  await dialog.getByRole("textbox").first().fill("Yes, both changes are fine.")
  const keep = dialog.getByRole("button", { name: "Keep this one" })
  await keep.waitFor()
  await dialog.getByText("No. Please hold off for now.", { exact: true }).waitFor()
  await me.shot("home-asks")
  await keep.click()
  await until("the other window has the one he kept", async () => await box.inputValue() === "Yes, both changes are fine.")
  await until("Gmail has only the one he kept", () => drafts("Contract").join() === "Yes, both changes are fine.")
  assert.deepEqual(sent("Contract"), [])
  await dialog.getByRole("button", { name: /^Send/ }).click()
  await until("it goes", () => sent("Contract").length === 1)
  await until("no draft is left in Gmail", () => !drafts("Contract").length)
  await until("the other window lets go of it", async () => !(await box.count()))
  await other.shot("other-window-after")
  await other.close()
  const mail = await inMail("Contract redlines", me, "Sent")
  await settle(1_500)
  assert.equal(await mail.box.count(), 0)
  await me.shot("mail-after-refused")
  await me.reopen()
  const again = await inMail("Contract redlines", me, "Sent")
  await settle(3_000)
  assert.equal(await again.box.count(), 0)
  await me.shot("mail-after-refused-reopened")
  assert.equal(sent("Contract").at(-1), "Yes, both changes are fine.")
  assert.deepEqual(drafts("Contract"), [])
})

test("words he typed on Home just before Remy closed are on Home and in Mail when it opens", async () => {
  const dialog = await card(/^Priya Shah/)
  await dialog.getByRole("textbox").first().fill("Slide 7 is fixed.")
  await me.reopen()
  assert.equal(await (await replyIn("Q4 deck")).inputValue(), "Slide 7 is fixed.")
  assert.equal(await (await card(/^Priya Shah/)).getByRole("textbox").first().inputValue(), "Slide 7 is fixed.")
  await until("Gmail has it", () => drafts("Q4 deck").join() === "Slide 7 is fixed.")
  await me.page.keyboard.press("Escape")
})

test("typing on Home takes no place of a reply its card can't show, until he says so", async () => {
  const other = await open()
  const box = await replyIn("Q4 deck", other)
  const writer = other.page.locator("[data-mail-writer]")
  await writer.getByRole("button", { name: "Cc Bcc" }).click()
  await writer.getByLabel("Cc", { exact: true }).fill("ana@example.com,")
  await box.fill("Ana, can you check slide 7 with me?")
  await until("Gmail has it", () => drafts("Q4 deck").join() === "Ana, can you check slide 7 with me?")
  await other.close()
  const saved = () => rig.services.world.gmail.all.find((one) => one.labelIds.includes("DRAFT") && one.subject.includes("Q4 deck"))
  const revision = saved().messageId
  assert.equal(saved().cc, "ana@example.com")
  const dialog = await card(/^Priya Shah/)
  await dialog.getByText("Your unsent reply is in Mail").waitFor()
  assert.equal(await dialog.getByRole("textbox").first().inputValue(), "")
  await dialog.getByRole("textbox").first().fill("All done.")
  await dialog.getByText("You have another reply in Mail").waitFor()
  await dialog.getByText("Review it there before replacing it.").waitFor()
  await dialog.getByRole("button", { name: "Open in Mail" }).waitFor()
  assert.equal(await dialog.getByRole("button", { name: "Keep this one" }).count(), 0)
  await settle(4_000)
  assert.deepEqual(drafts("Q4 deck"), ["Ana, can you check slide 7 with me?"])
  await me.shot("home-review-in-mail")
  assert.deepEqual([saved().messageId, saved().cc], [revision, "ana@example.com"])
  assert.deepEqual(sent("Q4 deck"), [])
  await me.page.keyboard.press("Escape")
})

test("an email he closed offline is in Drafts once the connection is back", async () => {
  await me.go("Mail")
  await me.page.getByRole("button", { name: /^Inbox/ }).first().click()
  await settle(1_000)
  await me.page.getByRole("button", { name: "Compose" }).first().click()
  const message = me.page.getByRole("dialog")
  await message.getByRole("combobox", { name: "To" }).fill("ana@example.com,")
  await message.getByRole("textbox", { name: "Subject" }).fill("Lunch on Friday")
  rig.mac.setOnline(false)
  await message.getByRole("textbox", { name: "Message" }).fill("Are you free at noon?")
  await me.page.keyboard.press("Escape")
  await settle(2_000)
  assert.ok(!drafts("Lunch").includes("Are you free at noon?"))
  rig.mac.setOnline(true)
  await until("Gmail has it", () => drafts("Lunch").includes("Are you free at noon?"), 30_000)
  await me.page.getByRole("button", { name: /^Drafts/ }).first().click()
  await me.page.locator("[aria-label=Conversations] [role=listitem]").filter({ hasText: "Lunch on Friday" }).first().waitFor()
  await me.shot("drafts-after-offline")
  assert.equal(rig.services.world.gmail.all.find(({ body }) => body === "Are you free at noon?").to, "ana@example.com")
  assert.deepEqual(rig.services.outbox.filter(({ subject }) => !/Dinner|Contract/.test(subject)), [], "only the two replies he sent went")
})

test("Typing the first line of a recipient-only Gmail reply autosaves with its Cc", async () => {
  const subject = "First line"
  const { threadId } = rig.services.deliver({ from: "Ana <ana@example.com>", subject, body: "Can you copy Sam?" })
  rig.services.begins({ to: "ana@example.com", body: "", thread: threadId })
  const saved = () => rig.services.world.gmail.all.filter((one) => one.threadId === threadId && one.labelIds.includes("DRAFT"))
  saved()[0].cc = "sam@example.com"
  const revision = saved()[0].messageId
  await me.reopen()
  const { reader, box } = await inMail(subject, me, "Drafts")
  await reader.getByLabel("Cc", { exact: true }).waitFor()
  assert.equal(await box.inputValue(), "")
  await box.fill("Copying Sam now.")
  await until("Gmail saved the first line", () => saved()[0]?.body === "Copying Sam now.")
  assert.deepEqual(saved().map(({ to, cc }) => [to, cc]), [["ana@example.com", "sam@example.com"]])
  assert.notEqual(saved()[0].messageId, revision)
  assert.deepEqual(sent(subject), [])
})

test("Escape keeps a recipient-only Gmail reply; only Discard removes it", async () => {
  const subject = "Copy only"
  const { threadId } = rig.services.deliver({ from: "Ana <ana@example.com>", subject, body: "Can you copy Sam?" })
  rig.services.begins({ to: "ana@example.com", body: "", thread: threadId })
  const saved = () => rig.services.world.gmail.all.find((one) => one.threadId === threadId && one.labelIds.includes("DRAFT"))
  saved().cc = "sam@example.com"
  const revision = saved().messageId
  await me.reopen()
  const { reader, box } = await inMail(subject, me, "Drafts")
  await box.waitFor()
  await reader.getByLabel("Cc", { exact: true }).waitFor()
  assert.equal(await box.inputValue(), "")
  const start = rig.mac.pageFrames.length
  await box.press("Escape")
  await box.waitFor({ state: "detached" })
  await settle(1_500)
  assert.ok(!rig.mac.pageFrames.slice(start).some(({ message }) => message.type === "mail.draft.discard"))
  assert.deepEqual([saved().messageId, saved().cc], [revision, "sam@example.com"])
  await reader.getByRole("button", { name: "Draft", exact: true }).click()
  await reader.getByRole("button", { name: "Close reply" }).click()
  await box.waitFor({ state: "detached" })
  await settle(1_500)
  assert.ok(!rig.mac.pageFrames.slice(start).some(({ message }) => message.type === "mail.draft.discard"))
  assert.deepEqual([saved().messageId, saved().cc], [revision, "sam@example.com"])
  await reader.getByRole("button", { name: "Draft", exact: true }).click()
  await reader.getByRole("button", { name: "Discard", exact: true }).click()
  await until("Gmail removed the reviewed reply", () => !saved())
  assert.deepEqual(sent(subject), [])
})
