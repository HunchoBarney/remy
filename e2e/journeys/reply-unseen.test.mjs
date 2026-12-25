import assert from "node:assert/strict"
import { after, before, test } from "node:test"
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"

/** Gmail quotes the newest message in every reply, so a yes given before someone wrote again would send words he never saw. */
let rig, me
const until = async (what, look) => { for (let tries = 0; tries < 200; tries++) { const found = await look(); if (found) return found; await new Promise((done) => setTimeout(done, 100)) } assert.fail(what) }
/** Opens the card of the first email Home asks him to send. */
const card = async (page = me.page) => { await page.getByRole("main").getByRole("article", { name: /^Send|^Reply/ }).first().getByRole("button").first().click(); const open = page.getByRole("dialog").getByRole("article"); await open.getByRole("textbox", { name: "Message" }).waitFor(); return open }
const button = (name, within) => within.getByRole("button", { name, exact: true })
const JORDAN = "Jordan Lee <jordan.lee@gmail.com>", NEW = "Wait, please keep PELICAN between us.", HIS = "We are in, see you at seven."

before(async () => {
  rig = await startRig({ next: true, connected: ["gmail"], keysVars: { RESPONSES_IN_FLIGHT_PER_INSTALL: "64", RESPONSES_PER_MINUTE: "600" } })
  me = await person(rig, { width: 1440, height: 900 })
})
after(async () => { await me?.close(); await rig?.stop() })

test("a reply he approves after someone wrote again isn't sent, keeps his words, and goes once he has seen the new message", async () => {
  await me.go("Chat")
  await me.ask("Reply to Jordan saying we are in")
  const thread = rig.services.world.gmail.all.find((one) => one.sender === JORDAN).threadId
  await me.go("Home")
  const first = await card()
  await first.getByRole("textbox", { name: "Message" }).fill(HIS)

  rig.services.deliver({ from: JORDAN, subject: "Re: Dinner Saturday?", body: NEW, thread })
  const wanted = { tool: "apps", args: { action: "run", tool: "GMAIL_REPLY_TO_THREAD", arguments: { thread_id: thread, recipient_email: "jordan.lee@gmail.com", message_body: HIS } } }
  let again = false
  const opened = Promise.withResolvers()
  rig.model.override = async (body) => {
    const input = JSON.stringify(body.input)
    if (again || !Array.isArray(body.input) || !input.includes("nothing was sent")) return
    if (!input.includes("PELICAN")) return { tool: "apps", args: { action: "run", tool: "GMAIL_FETCH_MESSAGE_BY_THREAD_ID", arguments: { thread_id: thread } } }
    again = true
    await opened.promise
    return wanted
  }
  // Long enough for the card to close before the send is held, so he opens it again before Remy asks again.
  rig.fault("GMAIL_FETCH_MESSAGE_BY_THREAD_ID", { delay: 1500 })
  await button("Send", first).click()
  const why = "Jordan Lee wrote after you were asked, so nothing was sent"
  const held = me.page.getByRole("main").getByRole("article").filter({ hasText: why })
  await Promise.race([held.waitFor(), until("nothing was said and nothing went", () => rig.services.outbox.length)])
  assert.deepEqual(rig.services.outbox, [])
  await held.getByRole("button").first().click()
  const open = me.page.getByRole("dialog").getByRole("article")
  await open.getByText(why).waitFor()
  assert.equal(await button("Send", open).count(), 0, "Send is offered before Remy asks again")
  opened.resolve()
  await button("Send", open).waitFor()
  assert.equal(await open.getByRole("textbox", { name: "Message" }).inputValue(), HIS, "the card he has open doesn't ask again with his words")
  await me.page.keyboard.press("Escape")
  await held.waitFor()
  assert.match(await held.innerText(), new RegExp(HIS))

  assert.equal(await held.count(), 1)
  assert.equal(await button("Send", held).count(), 0, "Send is offered beside a message he hasn't seen")
  const second = await card()
  await second.getByText(why).waitFor()
  await button("Send", second).click()
  await until("the second yes sent nothing", () => rig.services.outbox.length)
  assert.deepEqual(rig.services.outbox.map(({ to, body, quoted }) => [to, body, quoted]), [["jordan.lee@gmail.com", HIS, NEW]])
  await held.waitFor({ state: "detached" })

  await me.go("Mail")
  await me.page.locator("[aria-label=Conversations] [role=listitem]").filter({ hasText: "Jordan Lee" }).first().click()
  await me.sees(HIS)
  assert.equal(rig.services.calls.filter(({ tool }) => tool === "GMAIL_REPLY_TO_THREAD").length, 1)
  assert.deepEqual(me.errors, [])
})
