import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"
const rig = await startRig({ connected: ["gmail", "googlecalendar"], next: true, keysVars: { RESPONSES_IN_FLIGHT_PER_INSTALL: "64", RESPONSES_PER_MINUTE: "600" } })
const settle = (ms) => new Promise((r) => setTimeout(r, ms))
const reads = () => rig.services.calls.filter(c => /^GMAIL/.test(c.tool)).length
const state = async (me, label) => {
  await me.go("Home"); await settle(1500)
  const home = (await me.page.getByRole("main").innerText()).replace(/\n+/g, " | ")
  await me.shot(label + "-home")
  await me.go("Mail"); await settle(1500)
  await me.page.getByRole("button", { name: /^Needs reply/ }).click().catch(()=>{})
  await settle(1500)
  const rows = await me.page.locator("[aria-label=Conversations] [role=listitem]").allInnerTexts()
  const body = (await me.page.locator("body").innerText()).replace(/\n+/g, " ")
  const badge = await me.page.evaluate(() => [...document.querySelectorAll("button")].find(b => /^Mail/.test(b.textContent))?.getAttribute("aria-description"))
  console.log("=====", label, "badge", badge, "gmailcalls", reads())
  console.log("MAIL needs-reply", rows.length, rows.map(t => t.split("\n").slice(0,2).join(" ")).join(" || "))
  console.log("MAIL says", body.match(/You haven.t answered[^.]*\./)?.[0], body.match(/Needs reply ?\d+/)?.[0])
  console.log("HOME", home.slice(0, 900))
  await me.shot(label + "-mail")
  await me.go("Home"); await settle(800)
}
try {
  const me = await person(rig, { width: 1440, height: 900 })
  await me.sees("Design review", 30_000)
  await settle(5000)
  await state(me, "first")
  // Home send
  await me.page.getByRole("button", { name: "Review", exact: true }).first().click(); await settle(1500)
  await me.page.getByRole("button", { name: /^Send/ }).first().click(); await settle(8000)
  console.log("outbox", JSON.stringify(rig.services.outbox.map(o=>o.to)))
  await me.page.keyboard.press("Escape")
  await state(me, "home-send")
  // Mail send
  await me.go("Mail"); await settle(1000)
  await me.page.getByRole("button", { name: /^All|^Inbox/ }).first().click().catch(()=>{})
  await me.page.locator("[aria-label=Conversations] [role=listitem]").filter({ hasText: "Jordan Lee" }).first().click(); await settle(1500)
  await me.page.getByRole("main").getByRole("button", { name: /^Reply$/ }).first().click(); await settle(1000)
  await me.page.keyboard.type("Yes, count us in.")
  await me.page.getByRole("button", { name: /^Send/ }).first().click(); await settle(14000)
  console.log("outbox", JSON.stringify(rig.services.outbox.map(o=>o.to)))
  await state(me, "mail-send")
  // snooze from Home
  const card = me.page.locator("[data-item]").filter({ hasText: "Dana Wu" }).first()
  console.log("dana card", await card.count())
  await card.getByRole("button", { name: "Not now" }).click().catch(async (e) => { console.log("no Not now", e.message.split("\n")[0]); await card.locator("[role=button]").first().focus(); await me.page.keyboard.press("h") })
  await settle(4000)
  await state(me, "snooze")
  await me.close()
} finally { await rig.stop() }
