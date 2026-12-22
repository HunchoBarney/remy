import assert from "node:assert/strict"
import { after, afterEach, before, beforeEach, test } from "node:test"
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"

let rig, mac, me
const errors = []
before(async () => { rig = await startRig({ signIn: false }) })
after(async () => { await rig?.stop() })
beforeEach(async (t) => {
  rig.services.faults.splice(0)
  mac = rig.makeMac(t.name.replace(/\W+/g, "-"))
  await mac.signIn((await rig.invite()).code)
  await mac.start()
  me = await person({ mac, url: mac.url, opened: rig.opened, onQuit: rig.onQuit })
  me.page.setDefaultTimeout(8_000)
})
afterEach(async () => { errors.push(...me.errors); await me.close(); await mac.stop() })

const settle = (ms) => new Promise((done) => setTimeout(done, ms))
const allow = async (mailbox, email = "sam@riverastudio.dev") => {
  Object.assign(rig.services.signedIn, { mailbox, email })
  await me.signInPage("allow")
}
/** Presses `button`, and signs in to a Gmail account holding that kind of mail. */
const connect = async (mailbox, email, button = /^Gmail$/) => {
  const opened = rig.opened.length
  await me.click(button)
  for (let i = 0; i < 80 && rig.opened.length === opened; i++) await settle(100)
  await allow(mailbox, email)
}
const section = (title) => me.page.locator("section", { has: me.page.getByRole("heading", { name: title, exact: true }) })
const mail = async () => (await section("Mail").locator("li[data-item]").allInnerTexts()).map((row) => row.replace(/\s+/g, " "))
const settled = () => me.page.getByText(/^Looking through your last/).waitFor({ state: "detached", timeout: 30_000 })

test("the usual mailbox: people who are waiting, and what matters first in Mail", async () => {
  await connect(undefined)
  await me.sees("Needs you", 15_000)
  await me.sees("Theo Park")
  await settled()
  assert.match((await mail())[0], /Priya Shah/)
})

test("a quiet mailbox: his few emails, and never “nothing” above a question he hasn't answered", async () => {
  await connect("quiet")
  await me.sees("Projector for Thursday", 15_000)
  await me.sees("Looked through your last 14 days of email")
  assert.equal((await mail()).length, 5)
  assert.doesNotMatch(await me.text(), /Nothing needs you|Waiting on/)
})

test("a mailbox of newsletters: the person and the bill between them come first", async () => {
  await connect("newsletters")
  await section("Needs you").getByText("Which paper for your cards?").waitFor({ timeout: 15_000 })
  await settled()
  await me.sees(/^\d+\+ unread$/)
  assert.match((await mail())[0], /City Water/)
})

test("a busy mailbox: someone blocked since yesterday isn't buried, and a full read isn't called a failure", async () => {
  await connect("busy")
  await me.sees("Blocked on the release until you answer", 15_000)
  await settled()
  await me.sees(/as many as Remy reads at once/)
  await me.sees("Offsite headcount?")
  assert.equal(await me.page.getByRole("button", { name: "Try again" }).count(), 0)
  assert.doesNotMatch((await mail()).slice(0, 2).join(), /Build Bot|Acme Alerts/)
})

test("Gmail limits Remy at first: Home says it is reading, then fills in by itself", async () => {
  const clear = rig.fault("GMAIL_FETCH_EMAILS", { status: 429, message: "Quota exceeded" })
  await connect("newsletters")
  await me.sees("Looking through your last 14 days of email…")
  await settle(2_500)
  assert.doesNotMatch(await me.text(), /Couldn.t|Inbox empty|Nothing needs you/)
  clear()
  await me.sees("Which paper for your cards?", 20_000)
  assert.doesNotMatch(await me.text(), /Couldn.t/)
})

test("two Gmail accounts: Home lists both together", async () => {
  await connect("newsletters")
  await me.sees("Which paper for your cards?", 15_000)
  const { url } = await mac.ask({ type: "apps.connect", slug: "gmail" })
  rig.opened.push(url.replace("https://connect.composio.dev", new URL(rig.opened[0]).origin))
  await allow("quiet", "sam.rivera@gmail.com")
  await me.sees("Projector for Thursday", 15_000)
  await me.sees("2 accounts healthy")
  assert.match((await mail()).join("\n"), /City Water/)
})

test("a second Gmail account can be added by hand", { todo: "A connected Gmail only says Connected; nothing in the app opens another sign-in" }, async () => {
  await connect("quiet")
  await me.sees("Projector for Thursday", 15_000)
  await me.go("Settings")
  try {
    await me.page.getByRole("button", { name: "Apps", exact: true }).first().click()
    await me.page.getByRole("button", { name: "Add an app…" }).click()
    await me.page.getByRole("dialog").getByRole("button", { name: /account/i }).first().waitFor({ timeout: 3_000 })
  } finally {
    await me.page.keyboard.press("Escape")
    await me.go("Home")
  }
})

test("a sign-in that ended says so instead of “nothing”, and Reconnect brings the mail back", async () => {
  await connect("quiet")
  await me.sees("Projector for Thursday", 15_000)
  for (const row of rig.services.rows) if (row.user_id === mac.saved.accountID) row.status = "EXPIRED"
  await me.reopen()
  await me.sees(/^Gmail \(sam@riverastudio\.dev\) stopped/)
  assert.doesNotMatch(await me.text(), /Nothing needs you|Remy keeps watching|Projector for Thursday/)
  await connect("quiet", undefined, /^Reconnect/)
  await me.sees("Projector for Thursday", 15_000)
})

test("an account removed in Settings takes its mail with it, and another can be connected", async () => {
  await connect("newsletters")
  await me.sees("Which paper for your cards?", 15_000)
  await me.go("Settings")
  await me.page.getByRole("button", { name: "Apps", exact: true }).first().click()
  await me.click(/^Remove Gmail/)
  await me.page.getByRole("alertdialog").getByRole("button", { name: "Remove" }).click()
  await me.sees("No apps yet")
  await me.go("Home")
  await me.sees("Connect your apps")
  assert.doesNotMatch(await me.text(), /Oscar Lind|City Water/)
  await connect("quiet", "sam.rivera@gmail.com")
  await me.sees("Projector for Thursday", 15_000)
  assert.doesNotMatch(await me.text(), /Oscar Lind|City Water/)
})

test("nothing in the page broke", () => assert.deepEqual(errors, []))
