import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"
const rig = await startRig({ connected: ["gmail", "googlecalendar"], next: true, keysVars: { RESPONSES_IN_FLIGHT_PER_INSTALL: "64", RESPONSES_PER_MINUTE: "600" } })
const settle = (ms) => new Promise((r) => setTimeout(r, ms))
const out = "/home/user/.capy/artifacts/captain-remy-improvement-captain/renders/REMY-44"
try {
  const me = await person(rig, { width: 1440, height: 900 })
  await me.sees("Design review", 30_000); await settle(8000)
  const both = async (name) => {
    for (const [width, height] of [[1440, 900], [1080, 720]]) {
      await me.page.setViewportSize({ width, height }); await settle(1200)
      await me.page.screenshot({ path: out + "/" + name + "-" + width + "x" + height + ".png" })
    }
    await me.page.setViewportSize({ width: 1440, height: 900 }); await settle(500)
  }
  const nav = () => me.page.evaluate(() => [...document.querySelectorAll("button")].map((b) => b.innerText.replace(/\n+/g, " ")).filter((t) => /Needs you|Needs reply|total|See all/.test(t)))
  const main = async () => (await me.page.getByRole("main").innerText()).replace(/\n+/g, " | ")
  await me.go("Home"); await settle(2000)
  console.log("HOME", (await main()).match(/Needs you.{0,80}/)?.[0], JSON.stringify(await nav()))
  await me.page.getByRole("button", { name: "Review", exact: true }).first().click()
  await me.page.getByRole("button", { name: /^Send/ }).first().click(); await settle(6000)
  await me.page.keyboard.press("Escape")
  await me.go("Home"); await settle(1000)
  console.log("HOME after", (await main()).match(/Needs you.{0,80}/)?.[0], JSON.stringify(await nav()))
  await both("home-after-reply")
  await me.go("Mail"); await me.page.getByRole("button", { name: /^Needs reply/ }).click(); await settle(1500)
  console.log("MAIL", JSON.stringify(await nav()))
  await both("mail-needs-reply-after-home-reply")
  await me.go("Home"); await me.page.getByRole("button", { name: /^Needs you/ }).first().click(); await me.page.locator("[data-item]").first().waitFor(); await settle(1500)
  console.log("NEEDS", JSON.stringify(await nav()), (await main()).slice(0, 200))
  await me.page.locator("[data-item]").filter({ hasText: "All hands" }).first().scrollIntoViewIfNeeded(); await settle(800)
  await both("needs-you-invites-once")
  await me.close()
} finally { await rig.stop() }
