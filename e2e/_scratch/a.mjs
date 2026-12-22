import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"
const rig = await startRig({ connected: ["gmail", "googlecalendar"], next: true, keysVars: { RESPONSES_IN_FLIGHT_PER_INSTALL: "64", RESPONSES_PER_MINUTE: "600" } })
const settle = (ms) => new Promise((r) => setTimeout(r, ms))
try {
  const me = await person(rig, { width: 1440, height: 900 })
  await me.sees("Design review", 30_000)
  await settle(5000)
  console.log(await me.text())
  await me.shot("home")
  await me.go("Mail"); await settle(5000)
  console.log("----MAIL----\n" + await me.text())
  await me.shot("mail")
  console.log(JSON.stringify((await rig.mac.ask({ type: "mail.list", view: { label: "INBOX" } })).page.rows.map(r => [r.subject, r.from?.name, r.sort?.reply, r.sort?.kind, r.sort?.matters, r.labels])))
  await me.close()
} finally { await rig.stop() }
