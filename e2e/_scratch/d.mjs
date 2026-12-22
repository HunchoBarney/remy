
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"
const rig = await startRig({ connected: ["gmail", "googlecalendar"], next: true, keysVars: { RESPONSES_IN_FLIGHT_PER_INSTALL: "64", RESPONSES_PER_MINUTE: "600" } })
const settle = (ms) => new Promise((r) => setTimeout(r, ms))
const body = async (me) => (await me.page.locator("body").innerText()).replace(/\n+/g, " | ")
try {
  const me = await person(rig, { width: 1440, height: 900 })
  await me.sees("Design review", 30_000)
  await settle(5000)
  // answer Jordan from Mail
  await me.go("Mail"); await settle(1500)
  await me.page.locator("[aria-label=Conversations] [role=listitem]").filter({ hasText: "Jordan Lee" }).first().click(); await settle(1500)
  await me.shot("jordan"); await me.page.getByRole("main").getByRole("button", { name: /^Reply$/ }).first().click(); await settle(1000)
  await me.page.keyboard.type("Yes, count us in."); 
  await me.shot("typed"); await me.page.getByRole("button", { name: /^Send/ }).first().click(); await settle(1000)
  
  await settle(12000)
  console.log("outbox", JSON.stringify(rig.services.outbox.map(o=>[o.to, o.body])))
  await me.go("Home"); await settle(2000)
  console.log("HOME", (await body(me)).slice(0, 1500))
  await me.shot("home-after-mail-send")
  // snooze Dana from Home
  await me.page.getByRole("button", { name: "See all" }).click().catch(()=>{}); await settle(1500)
  console.log("NEEDS", (await body(me)).slice(0, 2500))
  await me.shot("needs")
  await me.close()
} finally { await rig.stop() }
