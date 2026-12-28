import assert from "node:assert/strict"
import { after, before, test } from "node:test"
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"

/** In the new app, starting with nothing connected: connecting what's missing, then a second account. */
let rig, me
const settle = (ms) => new Promise((done) => setTimeout(done, ms))
before(async () => {
  rig = await startRig({ next: true })
  for (let tries = 0; !rig.mac.features && tries < 200; tries++) await settle(50)
  me = await person(rig, { width: 1263, height: 686, dark: true })
  me.page.setDefaultTimeout(10_000)
})
after(async () => { await me?.close(); await rig?.stop() })

const button = (name) => me.page.getByRole("button", { name, exact: true }).first()
/** Presses `name`, then does `answer` on the sign-in page that opens, as the person at `email`. */
const signIn = async (name, answer = "allow", email = "sam@riverastudio.dev") => {
  const opened = rig.opened.length
  await button(name).click()
  for (let i = 0; i < 80 && rig.opened.length === opened; i++) await settle(100)
  assert.ok(rig.opened.length > opened, "no new sign-in page opened")
  Object.assign(rig.services.signedIn, { email, mailbox: email === "sam@riverastudio.dev" ? undefined : "quiet" })
  return me.signInPage(answer)
}
const accounts = async (slug) => (await rig.mac.ask({ type: "apps.list" })).apps.find((app) => app.slug === slug)?.accounts ?? []
const gmails = async () => (await accounts("gmail")).map(({ account }) => account).sort()
const toFolder = async () => {
  await me.go("Mail")
  if (!(await button("Add another account").isVisible())) await button("More").click()
}

test("Calendar with no calendar offers it, and after Gmail alone Home offers it until he dismisses it", async () => {
  await me.go("Calendar")
  await button("Connect Google Calendar").waitFor()
  await me.go("Mail")
  await signIn("Connect Gmail")
  await me.go("Home")
  await button("Connect Google Calendar").waitFor({ timeout: 20_000 })
  await button("Dismiss calendar offer").click()
  await button("Connect Google Calendar").waitFor({ state: "detached" })
  await me.reopen()
  await me.sees("Needs you", 20_000)
  assert.equal(await button("Connect Google Calendar").count(), 0)
  await me.go("Calendar")
  await signIn("Connect Google Calendar")
  await button("Connect Google Calendar").waitFor({ state: "detached", timeout: 20_000 })
})

test("⌘K finds people before People has been opened", async () => {
  // No reload here: this journey is already close to the 60 window requests a minute the Brain allows.
  await me.go("Home")
  await me.page.keyboard.press("Meta+k")
  await me.page.keyboard.type("Priya")
  const people = me.page.getByRole("group", { name: "People" })
  await people.getByText("priya@acme.co").first().waitFor()
  await people.getByText("priya.shah@acme.co").first().waitFor()
  await me.page.keyboard.press("Escape")
})

test("a second Gmail added from Settings is in Mail, and Settings has one button for adding an app", async () => {
  await me.go("Settings")
  await button("Apps").click()
  await button("Connect an app").waitFor()
  assert.equal(await me.page.getByRole("button", { name: /^(Add an app…|Connect an app)$/ }).count(), 1)
  await button("Connect an app").click()
  await me.page.getByRole("dialog").getByRole("textbox", { name: "Search apps" }).fill("gmail")
  await signIn("Add another account", "allow", "sam.personal@example.test")
  await me.page.keyboard.press("Escape")
  await button("Manage Gmail (sam.personal@example.test)").click()
  const actions = me.page.getByRole("region", { name: "Actions in Home" })
  await actions.getByText("Draft and send replies", { exact: true }).waitFor()
  await actions.getByText("Not verified for this account", { exact: true }).waitFor()
  for (const width of [1263, 560]) {
    await me.page.setViewportSize({ width, height: 686 })
    await me.page.waitForFunction(() => {
      const content = document.querySelector('[data-slot="popover-content"][aria-label="Gmail (sam.personal@example.test)"]')
      if (!content) return false
      const { left, right, top, bottom } = content.getBoundingClientRect()
      return left >= 0 && right <= innerWidth && top >= 0 && bottom <= innerHeight
    })
  }
  await me.page.setViewportSize({ width: 1263, height: 686 })
  await me.page.keyboard.press("Escape")
  await me.go("Mail")
  await me.sees("All mailboxes", 20_000)
  await me.sees("sam.personal@example.test")
  assert.deepEqual(await gmails(), ["sam.personal@example.test", "sam@riverastudio.dev"])
})

test("the same account picked again from Mail makes no second copy, and says so", async () => {
  await toFolder()
  const page = await signIn("Add another account", "allow", "sam.personal@example.test")
  assert.match(page, /already connected/)
  await me.sees("sam.personal@example.test is already connected. Nothing changed.")
  assert.deepEqual(await gmails(), ["sam.personal@example.test", "sam@riverastudio.dev"])
})

test("a sign-in he cancels changes nothing, and says so", async () => {
  await toFolder()
  const page = await signIn("Add another account", "deny", "someone.else@example.test")
  assert.match(page, /Sign-in failed/)
  await me.sees("Couldn’t sign in to Gmail. Nothing changed.")
  assert.deepEqual(await gmails(), ["sam.personal@example.test", "sam@riverastudio.dev"])
})
