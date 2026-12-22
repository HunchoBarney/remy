import { startRig } from "../rig.mjs"
const rig = await startRig({ connected: ["gmail", "googlecalendar"], next: true, keysVars: { RESPONSES_IN_FLIGHT_PER_INSTALL: "64", RESPONSES_PER_MINUTE: "600" } })
const settle = (ms) => new Promise((r) => setTimeout(r, ms))
try {
  for (let i = 0; !rig.mac.features && i < 200; i++) await settle(50)
  await rig.mac.ask({ type: "feed.get", mail: true, contacts: true })
  await settle(8000)
  const f = await rig.mac.ask({ type: "feed.get", mail: true, contacts: true })
  console.log("FEED", JSON.stringify(f.items.map(i => [i.app, i.kind, i.title.slice(0,30), i.from?.name, i.reply_expected, i.draft !== undefined, i.bundle ? "bundle": ""]), null, 0))
  console.log("MAIL", JSON.stringify(f.mail.filter(r => r.matters || r.can_reply).map(i => [i.title.slice(0,30), i.from?.name, i.reply_expected, i.matters, i.can_reply, i.answered, i.needed])))
  const rows = (await rig.mac.ask({ type: "mail.list", view: { label: "INBOX" } })).page.rows
  console.log("DESK", JSON.stringify(rows.filter(r => r.sort?.matters || r.sort?.reply === "yes").map(r => [r.subject.slice(0,30), r.sort.reply, r.sort.matters, r.sort.kind, r.sort.due !== undefined])))
  console.log(Object.keys(f))
  console.log("calendar", JSON.stringify((await rig.mac.ask({ type: "calendar.get" })).events?.filter(e=>e.response||e.rsvp||/hands/i.test(e.title)).slice(0,10)))
} finally { await rig.stop() }
