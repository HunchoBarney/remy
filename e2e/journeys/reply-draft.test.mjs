import assert from "node:assert/strict"
import { test } from "node:test"
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"

/** A reply waits for a draft he began in that conversation in Gmail itself, so nobody is answered twice. */
const until = async (what, look, ms = 20_000) => { for (const end = Date.now() + ms; Date.now() < end;) { const found = await look(); if (found) return found; await new Promise((done) => setTimeout(done, 100)) } assert.fail(what) }
const keysVars = { RESPONSES_IN_FLIGHT_PER_INSTALL: "64", RESPONSES_PER_MINUTE: "600" }
const BEGUN = "Not so fast, I still have to check"
const mail = (rig, name, about) => {
  const { threadId, sender } = rig.services.world.gmail.all.find((one) => one.sender.startsWith(name) && one.subject.includes(about))
  return { thread: threadId, to: /<(.+)>/.exec(sender)[1], drafts: () => rig.services.world.gmail.all.filter((one) => one.threadId === threadId && one.labelIds.includes("DRAFT")).map(({ body }) => body) }
}
const start = async (t, more) => {
  const rig = await startRig({ connected: ["gmail"], keysVars, ...more })
  const me = await person(rig, { width: 1263, height: 686, dark: true })
  t.after(async () => { await me.close(); await rig.stop() })
  me.page.setDefaultTimeout(15_000)
  return { rig, me, outbox: rig.services.outbox }
}

for (const scenario of ["first read", "copy", "bound"]) test(`Keep this one on Home, Send in Mail before autosave: ${scenario}`, async (t) => {
  const { rig, me, outbox } = await start(t, { next: true })
  const { page } = me, dana = mail(rig, "Dana Wu", "Contract")
  await me.go("Home")
  await me.sees(/Dana/, 60_000)
  const frames = (type) => rig.mac.pageFrames.map(({ message }) => message).filter((one) => one.type === type)
  const reads = () => frames("mail.thread").map(({ thread }) => thread).filter((one) => one?.id === dana.thread)
  const open = async () => {
    await me.go("Mail")
    await page.locator("[aria-label=Conversations] [role=listitem]").filter({ hasText: "Contract redlines" }).first().click()
    await reader.getByRole("heading", { name: /Contract redlines/ }).waitFor()
  }
  const reader = page.locator("[data-mail-reader]"), writer = reader.locator("[data-mail-writer]"), box = writer.locator("textarea")
  const bound = scenario === "bound", copy = scenario === "copy", mine = "I'll check by Friday."
  const drop = rig.services.begins({ ...dana, body: bound ? "Earlier words" : BEGUN })
  await page.evaluate(() => {
    const later = window.setTimeout.bind(window)
    window.setTimeout = (run, ms, ...args) => later(run, ms === 1500 ? 60000 : ms, ...args)
  })
  if (copy || bound) {
    await open()
    await reader.getByRole("button", { name: /^Draft / }).first().waitFor()
    assert.ok(reads().at(-1)?.saved_opened)
    if (bound) {
      await reader.getByRole("button", { name: /^Draft / }).first().click()
      assert.equal(await box.inputValue(), "Earlier words")
      await box.fill(mine)
      drop()
      rig.services.begins({ ...dana, body: BEGUN })
    }
    await me.go("Home")
  }
  const previous = reads().at(-1)
  await page.getByRole("navigation", { name: "Home" }).getByRole("button", { name: /^Needs you/ }).click()
  await page.getByRole("button", { name: /^Dana Wu/ }).first().click()
  const dialog = page.getByRole("dialog"), input = dialog.getByRole("textbox").first()
  if (!bound) {
    await dialog.getByText(/Your unsent reply is in/).waitFor()
    await input.fill(mine)
  }
  await dialog.getByText(BEGUN, { exact: true }).waitFor()
  assert.equal(await input.inputValue(), mine)
  const choice = frames("feed.detail").map(({ item }) => item.saved_reply).findLast((one) => one?.thread === dana.thread && one.gmail === BEGUN)
  assert.ok(choice?.version)
  if (bound) assert.ok(choice.version > previous.saved)
  if (copy) assert.equal(choice.version, previous.saved)
  if (!bound && !copy) assert.equal(reads().length, 0)
  await dialog.getByRole("button", { name: "Keep this one" }).click()
  await page.keyboard.press("Escape")
  await dialog.waitFor({ state: "hidden" })
  await open()
  assert.equal(await box.inputValue(), mine)
  if (copy) {
    await writer.getByRole("button", { name: "Cc Bcc" }).click()
    await writer.getByLabel("Cc", { exact: true }).fill("ana@example.com,")
    await writer.getByLabel("Bcc", { exact: true }).fill("ben@example.com,")
  }
  await writer.getByRole("button", { name: /^Send/ }).first().click()
  const sent = await until("Mail never handed off the chosen words", () => frames("mail.send").find(({ compose }) => compose.thread === dana.thread)?.compose)
  const current = reads().at(-1)
  const gmail = rig.services.world.gmail.all.find((one) => one.threadId === dana.thread && one.labelIds.includes("DRAFT"))
  assert.deepEqual([current.saved, sent.base, sent.draft, sent.opened, sent.text], [choice.version, choice.version, current.saved_draft, gmail.messageId, mine])
  assert.deepEqual([sent.opened_cc, sent.opened_people], [[], { to: [dana.to], bcc: [] }])
  assert.equal(frames("mail.draft.save").length, 0)
  await until("the chosen reply never went", () => outbox.length)
  const writes = rig.services.calls.filter(({ tool }) => /^GMAIL_(REPLY_TO_THREAD|SEND_|CREATE_EMAIL_DRAFT|UPDATE_DRAFT|DELETE_DRAFT)/.test(tool))
  assert.deepEqual(writes.map(({ tool }) => tool), ["GMAIL_REPLY_TO_THREAD"])
  const { recipient_email, extra_recipients, cc, bcc, attachment, message_body } = writes[0].args
  assert.deepEqual([recipient_email, extra_recipients, cc, bcc, attachment, message_body],
    [dana.to, undefined, copy ? ["ana@example.com"] : undefined, copy ? ["ben@example.com"] : undefined, undefined, mine])
  assert.deepEqual(dana.drafts(), [BEGUN])
  t.diagnostic(JSON.stringify({ scenario, before: previous?.saved, home: choice.version, mail: current.saved, send: sent.base, draft: sent.draft, opened: sent.opened, recipient_email, cc, bcc, files: attachment?.length ?? 0, writes: writes.map(({ tool }) => tool) }))
  assert.deepEqual(me.errors, [])
})

test("on Home, his words wait on the card for that draft, and go once it's gone or he keeps them over it", async (t) => {
  const { rig, me, outbox } = await start(t, { next: true })
  const card = async (who) => {
    await me.page.getByRole("button", { name: who }).first().click()
    return me.page.getByRole("dialog")
  }
  await me.go("Home")
  await me.page.getByRole("navigation", { name: "Home" }).getByRole("button", { name: /^Needs you/ }).click()

  const HIS = "The deck looks good."
  const priya = mail(rig, "Priya Shah", "Q4 deck")
  let dialog = await card(/^Priya Shah/)
  await dialog.getByRole("textbox").first().fill(HIS)
  await until("his words aren't saved", () => priya.drafts().includes(HIS))
  const drop = rig.services.begins({ ...priya, body: BEGUN })
  const send = () => dialog.getByRole("button", { name: /^Send/ }).first().click()
  await send()
  await dialog.getByText(/You have an unsent draft in that conversation, so nothing was sent\. Finish or delete it in Gmail first/).first().waitFor()
  await dialog.getByRole("button", { name: "Open in Gmail" }).last().waitFor()
  await me.shot("home-held")
  assert.deepEqual(outbox, [])
  assert.equal(await dialog.getByRole("textbox").first().inputValue(), HIS)
  assert.deepEqual(priya.drafts().sort(), [HIS, BEGUN].sort())
  drop()
  await send()
  await until("his reply never went", () => outbox.length)
  await dialog.waitFor({ state: "hidden" })
  assert.deepEqual(outbox.map(({ to, body }) => [to, body]), [[priya.to, HIS]])

  outbox.length = 0
  const dana = mail(rig, "Dana Wu", "Contract")
  rig.services.begins({ ...dana, body: BEGUN })
  dialog = await card(/^Dana Wu/)
  await dialog.getByText(/Your unsent reply is in/).waitFor()
  await dialog.getByRole("textbox").first().fill("Both are fine.")
  await dialog.getByText(BEGUN, { exact: true }).waitFor()
  await me.shot("home-begun-before")
  await dialog.getByRole("button", { name: "Keep this one" }).click()
  await until("Gmail has only the one he kept", () => dana.drafts().join() === "Both are fine.")
  await send()
  await until("the reply he kept never went", () => outbox.length)
  assert.deepEqual(outbox.map(({ to, body }) => [to, body]), [[dana.to, "Both are fine."]])
  assert.deepEqual(me.errors, [])
})

test("in Chat, he is asked again, told that draft stays, and his next yes sends once", async (t) => {
  const { rig, me, outbox } = await start(t)
  const jordan = mail(rig, "Jordan Lee", "Dinner")
  const cards = () => rig.mac.frames.filter(({ message }) => message.type === "confirm").map(({ message }) => message)
  await me.go("Chat")
  await me.ask("Reply to Jordan saying we are in")
  await until("he wasn't asked", () => cards().length)
  rig.services.begins({ ...jordan, body: BEGUN })
  await me.ask("Yes")
  await until("he wasn't asked again", () => cards().length === 2)
  await me.sees(/You have an unsent draft in that conversation, so nothing was sent\. If you send this, that draft stays/)
  await me.shot("chat-draft-held")
  assert.deepEqual(outbox, [])
  await me.ask("Yes")
  await until("the second yes sent nothing", () => outbox.length)
  assert.deepEqual([outbox.map(({ to }) => to), jordan.drafts(), cards().length], [[jordan.to], [BEGUN], 2])
  assert.deepEqual(me.errors, [])
})
