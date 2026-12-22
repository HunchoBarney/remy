import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"
const rig = await startRig({ connected: ["gmail", "googlecalendar"], next: true, keysVars: { RESPONSES_IN_FLIGHT_PER_INSTALL: "64", RESPONSES_PER_MINUTE: "600" } })
const settle = (ms) => new Promise((r) => setTimeout(r, ms))
try {
  const me = await person(rig, { width: 1440, height: 900 })
  await me.sees("Design review", 30_000)
  await settle(8000)
  const feed = await rig.mac.ask({ type: "feed.get", mail: true })
  console.log("invites", JSON.stringify(feed.items.filter(i => i.kind === "invite").map(i => [i.id, i.title, i.url, i.due_at])))
  const s = await rig.mac.ask({ type: "suggestions.get" }).catch(e => ({ error: e.message }))
  console.log("sugg", JSON.stringify(s.suggestions?.map(x => [x.id, x.rule?.id, x.title, x.why, x.source?.length]) ?? s))
  console.log((await me.page.getByRole("main").innerText()).replace(/\n+/g, " | "))
  await me.shot("home")
  await me.close()
} finally { await rig.stop() }
