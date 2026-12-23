import assert from "node:assert/strict"
import { after, before, test } from "node:test"
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"

/** He acts in one place and another says so, with nothing reloaded or opened in between. */
let rig, me
before(async () => {
  rig = await startRig({ connected: ["gmail", "googlecalendar"], next: true, keysVars: { RESPONSES_IN_FLIGHT_PER_INSTALL: "64", RESPONSES_PER_MINUTE: "600" } })
  me = await person(rig)
  await me.sees("Design review", 30_000)
})
after(async () => {
  await me?.close()
  await rig?.stop()
})

const settle = (ms) => new Promise((done) => setTimeout(done, ms))
const eventually = async (read, expected) => {
  for (const until = Date.now() + 20_000; Date.now() < until; await settle(200)) if (JSON.stringify(await read()) === JSON.stringify(expected)) break
  assert.deepEqual(await read(), expected)
}
const button = (name, within = me.page) => within.getByRole("button", { name })
/** The number on Mail in the rail. */
const badge = () => me.page.evaluate(() => Number.parseInt(document.querySelector("nav[aria-label=Areas] button[aria-label=Mail]")?.getAttribute("aria-description") ?? "0"))
const conversations = () => me.page.locator("[aria-label=Conversations] [role=listitem]")
/** Needs reply pages in older mail, and lists a person's email until Remy has read it (lib/mail-needs.ts), so compare only once it has. */
const mailRead = () => rig.mac.pageFrames.findLast(({ to, message }) => to === "page" && message.mail)?.message.mail.every((one) => one.reply_expected !== null || !one.matters)
const needsReply = async () => {
  await me.go("Mail")
  await button(/^Needs reply/).click()
  return (await conversations().allInnerTexts()).map((row) => row.split("\n")[1]).sort()
}
/** Who and what is on Needs you, all of it. */
const needsYou = async () => {
  await me.go("Home")
  await button(/^Needs you/, me.page.getByRole("complementary")).or(button(/^Needs you/)).first().click()
  await me.page.locator("[data-item]").first().waitFor()
  return (await me.page.getByRole("main").innerText()).replace(/\n+/g, " | ")
}
const waits = async (who) => (await needsYou()).includes(who)
const approve = async (name) => me.page.locator("button", { hasText: name }).filter({ visible: true }).last().click()

test("Mail and Home count the same people from the start, and each invite once", async () => {
  await eventually(badge, 5)
  await eventually(mailRead, true)
  await eventually(needsReply, ["Dana Wu", "Jordan Lee", "Marcus Bell", "Mom", "Priya Shah"])
  const home = await needsYou()
  assert.equal(home.split("Vendor demo").length, 2, home)
  assert.ok(!home.includes("Google: \""), home)
})

test("an email he answers on Home leaves Needs reply and the Mail badge", async () => {
  await me.go("Home")
  await me.page.getByRole("button", { name: "Review", exact: true }).first().click()
  await button(/^Send/).first().click()
  await eventually(badge, 4)
  await eventually(needsReply, ["Dana Wu", "Jordan Lee", "Marcus Bell", "Mom"])
})

test("an email he answers in Mail leaves Needs you", async () => {
  assert.ok(await waits("Re: Dinner Saturday?") || await waits("Dinner Saturday?"))
  await me.go("Mail")
  await conversations().filter({ hasText: "Jordan Lee" }).first().click()
  await button(/^Reply$/, me.page.getByRole("main")).first().click()
  await me.page.keyboard.type("Yes, count us in.")
  await button(/^Send/).first().click()
  await eventually(badge, 3)
  await eventually(() => waits("Dinner Saturday?"), false)
})

test("an email he puts off on Home leaves Needs reply and the Mail badge", async () => {
  await needsYou()
  const card = me.page.locator("[data-item]").filter({ hasText: "Dana Wu" }).first()
  await card.getByRole("button", { name: "Review", exact: true }).click()
  await me.page.getByRole("dialog").getByRole("button", { name: /^More/ }).click()
  await me.page.getByRole("menuitem", { name: "Snooze until tomorrow" }).click()
  await eventually(badge, 2)
  await eventually(needsReply, ["Marcus Bell", "Mom"])
})

test("an email Remy answers after his yes leaves Needs reply, the Mail badge and Needs you", async () => {
  await me.go("Chat")
  await me.ask("Reply to Marcus saying Thursday works.")
  await approve(/^Send$/)
  await eventually(badge, 1)
  await eventually(needsReply, ["Mom"])
  assert.ok(!(await needsYou()).includes("Intro call this week?"))
})

test("an invite he accepts on Home, or Remy after his yes, leaves Needs you", async () => {
  const invites = async () => (await rig.mac.ask({ type: "feed.get" })).items.filter((item) => item.kind === "invite")
  await needsYou()
  const [first] = await invites()
  await me.page.getByRole("radiogroup", { name: "Going?" }).first().getByRole("radio", { name: "Yes" }).click()
  await eventually(async () => (await needsYou()).includes(first.title), false)
  const next = (await invites())[0]
  rig.model.override = (body) => {
    const input = JSON.stringify(Array.isArray(body.input) ? body.input.at(-1) : body.input)
    if (!body.text?.format && body.tool_choice !== "required" && input.includes("Accept that one too")) return { tool: "apps", args: { action: "run", tool: "GOOGLECALENDAR_PATCH_EVENT", arguments: { calendar_id: "primary", event_id: next.id.split(":p:")[1], rsvp_response: "accepted" } } }
  }
  await me.go("Chat")
  await me.ask("Accept that one too")
  rig.model.override = undefined
  await approve(/^Change$/)
  await eventually(async () => (await needsYou()).includes(next.title), false)
})
