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
  const startFrame = rig.mac.frames.length
  rig.services.begins({ ...dana, body: BEGUN })
  dialog = await card(/^Dana Wu/)
  await dialog.getByText(/Your unsent reply is in/).waitFor()
  await dialog.getByRole("textbox").first().fill("Both are fine.")
  await me.shot("home-begun-before")
  await dialog.getByText(BEGUN, { exact: true }).waitFor()
  await dialog.getByRole("button", { name: "Keep this one" }).click()
  await until("Gmail has only the one he kept", () => dana.drafts().join() === "Both are fine.").catch((error) => {
    const events = rig.mac.frames.slice(startFrame).map(({ message }) => message)
    const saves = events.filter((m) => m.type === "mail.draft.save").map((m) => ({
      chosen: m.compose.text === "Both are fine.", pinned: !!m.compose.opened, draft: !!m.compose.draft, base: m.base,
      answer: events.find((one) => one !== m && one.id === m.id)?.type,
    }))
    const views = events.flatMap((m) => [m.item, ...(Array.isArray(m.items) ? m.items : [])].filter((one) => one?.saved_reply?.thread === dana.thread)
      .map((one) => [one.saved_reply.version, !!one.draft, one.saved_reply.alternative === BEGUN]))
    t.diagnostic(JSON.stringify({ saves, views, inGmail: dana.drafts().map((text) => text === BEGUN ? "original" : text === "Both are fine." ? "chosen" : "other") }))
    throw error
  })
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
