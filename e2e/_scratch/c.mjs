
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"
const rig = await startRig({ connected: ["gmail", "googlecalendar"], next: true, keysVars: { RESPONSES_IN_FLIGHT_PER_INSTALL: "64", RESPONSES_PER_MINUTE: "600" } })
const settle = (ms) => new Promise((r) => setTimeout(r, ms))
const counts = async (me) => me.page.evaluate(() => ({
  badge: [...document.querySelectorAll("button")].find(b => /^Mail/.test(b.textContent))?.getAttribute("aria-description"),
  needs: [...document.querySelectorAll("button,a")].map(b=>b.textContent).find(t => /^Needs you/.test(t)),
}))
const mailState = async (me, label) => {
  await me.go("Mail"); await settle(1500)
  await me.page.getByRole("button", { name: /^Needs reply/ }).click().catch(()=>{})
  await settle(1500)
  console.log(label, JSON.stringify(await counts(me)), (await me.page.locator("body").innerText()).replace(/\n+/g, " | ").slice(0, 1500))
  await me.shot(label)
  await me.go("Home"); await settle(1000)
}
try {
  const me = await person(rig, { width: 1440, height: 900 })
  await me.sees("Design review", 30_000)
  await settle(5000)
  console.log("first", JSON.stringify(await counts(me)))
  await mailState(me, "first-mail")
  await me.page.getByRole("button", { name: "Review", exact: true }).first().click()
  await settle(1500)
  console.log((await me.page.locator("body").innerText()).replace(/\n+/g, " | ").slice(0, 2000))
  await me.shot("review")
  await me.page.getByRole("button", { name: /^Send/ }).first().click()
  await settle(8000)
  console.log("outbox", JSON.stringify(rig.services.outbox.map(o=>[o.to, o.body])))
  console.log("after-send home", JSON.stringify(await counts(me)))
  await mailState(me, "after-send-mail")
  await me.close()
} finally { await rig.stop() }
