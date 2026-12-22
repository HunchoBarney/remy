import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"
const rig = await startRig({ connected: ["gmail", "googlecalendar"], next: true, keysVars: { RESPONSES_IN_FLIGHT_PER_INSTALL: "64", RESPONSES_PER_MINUTE: "600" } })
const settle = (ms) => new Promise((r) => setTimeout(r, ms))
const badge = (me) => me.page.evaluate(() => document.querySelector('nav[aria-label=Areas] button[aria-label=Mail]')?.getAttribute("aria-description"))
const jordan = async () => {
  const feed = await rig.mac.ask({ type: "feed.get", mail: true })
  return JSON.stringify({ items: feed.items.filter(i => /Jordan/.test(i.from?.name ?? "")).map(i => [i.id.split(":").slice(2).join(":"), i.kind]), mail: feed.mail?.filter(i => /Jordan/.test(i.from?.name ?? "")).map(i => ({ id: i.id.split(":").slice(2).join(":"), a: i.answered, d: i.dealt, m: i.matters, r: i.reply_expected })) })
}
try {
  const me = await person(rig, { width: 1440, height: 900 })
  await me.sees("Design review", 30_000); await settle(5000)
  await me.go("Mail"); await settle(1500)
  console.log("before", await badge(me), await jordan())
  await me.go("Chat")
  console.log((await me.ask("Reply to Jordan saying We are in, book it")).text.slice(0, 200))
  await settle(1500)
  const n = rig.services.calls.length
  await me.page.locator("button", { hasText: /^Send$/ }).filter({ visible: true }).last().click({ timeout: 5000 })
  for (const s of [2, 4, 8]) { await settle(s * 1000); console.log("after", s, await badge(me), await jordan()) }
  console.log("calls", rig.services.calls.slice(n).map(c => c.tool).join(","))
  await me.go("Home"); await settle(1500); await me.shot("home-after-reply")
  console.log("HOME", (await me.page.getByRole("main").innerText()).replace(/\n+/g, " | ").slice(0, 700))
  const events = (await rig.mac.ask({ type: "feed.get" })).items.filter(i => i.kind === "invite")
  console.log("invites", events.map(e => e.title).join())
  const first = events.find(i => i.title === "Vendor demo")
  rig.model.override = (body) => {
    const input = JSON.stringify(Array.isArray(body.input) ? body.input.at(-1) : body.input)
    if (!body.text?.format && body.tool_choice !== "required" && input.includes("Please RSVP yes to the demo")) return { tool: "apps", args: { action: "run", tool: "GOOGLECALENDAR_PATCH_EVENT", arguments: { calendar_id: "primary", event_id: first.id.split(":p:")[1], rsvp_response: "accepted" } } }
  }
  await me.go("Chat")
  await me.ask("Please RSVP yes to the demo")
  rig.model.override = undefined
  await settle(1500)
  const m = rig.services.calls.length
  await me.page.locator("button", { hasText: /^Change$/ }).filter({ visible: true }).last().click({ timeout: 5000 })
  await settle(8000)
  console.log("calls", rig.services.calls.slice(m).map(c => c.tool).join(","))
  console.log("invites after", (await rig.mac.ask({ type: "feed.get" })).items.filter(i => i.kind === "invite").map(e => e.title).join())
  await me.go("Home"); await settle(1500)
  console.log("HOME", (await me.page.getByRole("main").innerText()).replace(/\n+/g, " | ").slice(0, 700))
} finally { await rig.stop() }
