import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"
/** What each thing he does costs in calls to his apps: everything made in the 20 s after it. */
const rig = await startRig({ connected: ["gmail", "googlecalendar"], next: true, keysVars: { RESPONSES_IN_FLIGHT_PER_INSTALL: "64", RESPONSES_PER_MINUTE: "600" } })
const settle = (ms) => new Promise((r) => setTimeout(r, ms))
const since = (n) => Object.entries(rig.services.calls.slice(n).reduce((all, c) => ({ ...all, [c.tool]: (all[c.tool] ?? 0) + 1 }), {})).map(([tool, count]) => tool + " x" + count).join(", ") || "none"
try {
  const me = await person(rig, { width: 1440, height: 900 })
  const press = (name) => me.page.locator("button", { hasText: name }).filter({ visible: true }).last().click({ timeout: 8000 })
  const measure = async (label, act) => {
    const n = rig.services.calls.length
    try { await act(); await settle(20000); console.log("CALLS", label, "|", since(n)) }
    catch (error) { console.log("CALLS", label, "| FAILED", error.message.split("\n")[0], "|", since(n)) }
  }
  const needs = async () => { await me.go("Home"); await me.page.getByRole("button", { name: /^Needs you/ }).first().click(); await me.page.locator("[data-item]").first().waitFor() }
  await me.sees("Design review", 30_000); await settle(30000)
  console.log("CALLS first connect |", since(0))
  await measure("idle", async () => {})
  await me.go("Home")
  await measure("Home send", async () => { await me.page.getByRole("button", { name: "Review", exact: true }).first().click(); await me.page.getByRole("button", { name: /^Send/ }).first().click() })
  await me.page.keyboard.press("Escape")
  await needs()
  await measure("put off", async () => {
    await me.page.locator("[data-item]").filter({ hasText: "Dana Wu" }).first().getByRole("button", { name: "Review", exact: true }).click()
    await me.page.getByRole("dialog").getByRole("button", { name: /^More/ }).click()
    await me.page.getByRole("menuitem", { name: "Snooze until tomorrow" }).click()
  })
  await me.page.keyboard.press("Escape")
  await needs()
  await measure("accept on Home", async () => { await me.page.getByRole("button", { name: /^Accept/ }).first().click() })
  await me.go("Mail"); await settle(3000)
  await measure("Mail reply", async () => {
    await me.page.locator("[aria-label=Conversations] [role=listitem]").filter({ hasText: "Jordan Lee" }).first().click()
    await me.page.getByRole("main").getByRole("button", { name: /^Reply$/ }).first().click()
    await me.page.keyboard.type("Yes, count us in.")
    await me.page.getByRole("button", { name: /^Send/ }).first().click()
  })
  await me.go("Chat")
  await me.ask("Reply to Marcus saying Thursday works.")
  await settle(5000)
  await measure("Remy send after yes", async () => { await press(/^Send$/) })
  const next = (await rig.mac.ask({ type: "feed.get" })).items.find((item) => item.kind === "invite")
  rig.model.override = (body) => {
    const input = JSON.stringify(Array.isArray(body.input) ? body.input.at(-1) : body.input)
    if (!body.text?.format && body.tool_choice !== "required" && input.includes("Accept that one too")) return { tool: "apps", args: { action: "run", tool: "GOOGLECALENDAR_PATCH_EVENT", arguments: { calendar_id: "primary", event_id: next.id.split(":p:")[1], rsvp_response: "accepted" } } }
  }
  await me.ask("Accept that one too")
  rig.model.override = undefined
  await settle(5000)
  await measure("Remy accept after yes", async () => { await press(/^Change$/) })
  await measure("idle again", async () => {})
  await me.close()
} finally { await rig.stop() }
