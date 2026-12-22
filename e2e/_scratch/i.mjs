import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"
const rig = await startRig({ connected: ["gmail", "googlecalendar"], next: true, keysVars: { RESPONSES_IN_FLIGHT_PER_INSTALL: "64", RESPONSES_PER_MINUTE: "600" } })
const settle = (ms) => new Promise((r) => setTimeout(r, ms))
const state = async (me, label) => {
  await me.go("Home"); await settle(1500)
  const home = (await me.page.getByRole("main").innerText()).replace(/\n+/g, " | ")
  await me.go("Mail"); await settle(1500)
  await me.page.getByRole("button", { name: /^Needs reply/ }).click().catch(()=>{}); await settle(1500)
  const rows = await me.page.locator("[aria-label=Conversations] [role=listitem]").allInnerTexts()
  const badge = await me.page.evaluate(() => document.querySelector('nav[aria-label=Areas] button[aria-label=Mail]')?.getAttribute("aria-description"))
  console.log(label, "| badge", badge, "| mail", rows.map(t => t.split("\n")[1]).join(","), "| home", home.match(/Needs you \|[^|]*\|[^|]*/)?.[0], "| invite", /Vendor demo/.test(home))
  await me.go("Home"); await settle(500)
}
try {
  const me = await person(rig, { width: 1440, height: 900 })
  await me.sees("Design review", 30_000); await settle(5000)
  await state(me, "before")
  await me.go("Chat")
  console.log((await me.ask("Reply to Jordan saying We are in, book it")).text.slice(0, 200))
  await settle(1500); await me.shot("asked")
  console.log("buttons", JSON.stringify((await me.page.getByRole("main").getByRole("button").allInnerTexts()).filter(Boolean).slice(-6)))
  await me.page.locator("button", { hasText: /^(Send|Change)$/ }).filter({ visible: true }).last().click({ timeout: 5000 }).catch(async (e) => console.log("no approve", e.message.slice(0, 700), JSON.stringify(await me.page.locator("button").evaluateAll(bs => bs.filter(b => /^(Send|Change|Not now)/.test(b.textContent)).map(b => [b.textContent, b.getAttribute("aria-label"), b.disabled, b.getAttribute("aria-disabled"), b.offsetParent !== null])))))
  await settle(8000)
  console.log("outbox", rig.services.outbox.map(o => o.to).join())
  await state(me, "remy-reply")
  const events = (await rig.mac.ask({ type: "feed.get" })).items.filter(i => i.kind === "invite")
  console.log("invites", events.length, events[0]?.id)
  const first = events.find(i => i.title === "Vendor demo")
  rig.model.override = (body) => {
    const input = JSON.stringify(Array.isArray(body.input) ? body.input.at(-1) : body.input)
    if (!body.text?.format && body.tool_choice !== "required" && input.includes("Please RSVP yes to the demo")) return { tool: "apps", args: { action: "run", tool: "GOOGLECALENDAR_PATCH_EVENT", arguments: { calendar_id: "primary", event_id: first.id.split(":p:")[1], rsvp_response: "accepted" } } }
  }
  await me.go("Chat")
  console.log((await me.ask("Please RSVP yes to the demo")).text.slice(0, 300))
  rig.model.override = undefined
  await settle(1500); await me.shot("asked")
  console.log("buttons", JSON.stringify((await me.page.getByRole("main").getByRole("button").allInnerTexts()).filter(Boolean).slice(-6)))
  await me.page.locator("button", { hasText: /^(Send|Change)$/ }).filter({ visible: true }).last().click({ timeout: 5000 }).catch(async (e) => console.log("no approve", e.message.slice(0, 700), JSON.stringify(await me.page.locator("button").evaluateAll(bs => bs.filter(b => /^(Send|Change|Not now)/.test(b.textContent)).map(b => [b.textContent, b.getAttribute("aria-label"), b.disabled, b.getAttribute("aria-disabled"), b.offsetParent !== null])))))
  await settle(8000)
  console.log("calls", rig.services.calls.filter(c => /PATCH/.test(c.tool)).map(c => JSON.stringify(c.args)).join())
  await state(me, "remy-accept")
  await me.close()
} finally { await rig.stop() }
