import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { createRequire } from "node:module"
import { realpathSync } from "node:fs"
import { cache, repo } from "./cloud.mjs"

export const ME = { name: "Sam Rivera", email: "sam@riverastudio.dev" }
const HOUR = 3_600_000
const DAY = 24 * HOUR
/** The day that many days from now, as an email writes it. */
const ahead = (days, format) => new Date(Date.now() + days * DAY).toLocaleDateString("en-US", { month: "long", day: "numeric", ...format })
const YEAR = { year: "numeric" }
const FULL = { weekday: "long", year: "numeric" }

const MAIL = [
  [0.6, "Priya Shah", "priya.shah@acme.co", "Re: Q4 deck", "Hi Sam,\n\nThe deck reads well. Two things before it goes to the board: slide 7 still says 18% growth and finance now has 16.4%, and the hiring slide needs the two open roles.\n\nCan you send me the corrected version by 4pm tomorrow? I present at 9 the morning after.\n\nPriya", "IMPORTANT"],
  [2.1, "Jordan Lee", "jordan.lee@gmail.com", "Dinner Saturday?", "Hey! Lena and I are booking Nopa for Saturday at 7. Are you two in? They need a number by tonight."],
  [3.4, "Dana Wu", "dana@acme.co", "Contract redlines, need your OK", "Sam, legal came back with two changes to section 4 (payment within 45 days instead of 30, and a 60 day exit). I think both are fine. If you agree, reply yes and I'll send it for signature today.\n\nDana", "IMPORTANT"],
  [5.2, "Greg Hollis", "greg.h@outlook.com", "Water shutoff Wednesday 9 to 12", "Hi all, the plumber is replacing the main valve on Wednesday. No water from 9am to noon. Please run what you need before then. Greg"],
  [7.5, "Alaska Airlines", "no-reply@alaskaair.com", "Your trip to Seattle: confirmation HKQWTR", `Confirmation code HKQWTR\n\nAS 1121 San Francisco (SFO) to Seattle (SEA)\n${ahead(20, FULL)}, departs 8:15 AM, arrives 10:24 AM\nSeat 14C\n\nAS 1140 Seattle (SEA) to San Francisco (SFO)\n${ahead(22, FULL)}, departs 6:40 PM, arrives 8:52 PM\n\nTotal charged: $318.40`, "CATEGORY_UPDATES"],
  [9, "Mom", "linda.rivera@icloud.com", "Christmas Eve", "Are you still coming for Christmas Eve? Dad wants to know if you're bringing the pie. Call me when you can. Love you", "CATEGORY_PERSONAL"],
  [20, "Marcus Bell", "marcus@northwindlabs.io", "Intro call this week?", "Hi Sam, thanks for getting back to me. I'm free Tuesday 2 to 4pm or Wednesday before 11am Pacific. Does either work for a 30 minute call? Happy to send an invite.\n\nMarcus Bell\nNorthwind Labs"],
  [22, "PG&E", "no-reply@pge.com", `Your bill is ready: $142.18 due ${ahead(14)}`, `Your statement is ready.\nAmount due: $142.18\nDue date: ${ahead(14, YEAR)}\nAutopay is off for this account.`, "CATEGORY_UPDATES"],
  [27, "Theo Park", "theo@acme.co", "Retry logic keeps firing twice", "Sam, the webhook retry in billing-service fires twice when Stripe is slow. Repro: run the slow-webhook test, look at the second attempt. I think retryDelay is reset inside the loop. Could you take a look before the release on Wednesday?", "IMPORTANT"],
  [30, "Lena Ortiz", "lena.ortiz@gmail.com", "Photos from Tahoe", "Finally uploaded them! The one of you falling off the sled is my favourite."],
  [46, "City of San Francisco", "noreply@sfgov.org", `Residential parking permit expires ${ahead(25)}`, `Your permit S-20418 expires on ${ahead(25, YEAR)}. Renew online to avoid a citation. You need proof of address and your plate number.`, "CATEGORY_UPDATES"],
  [51, "Marcus Bell", "marcus@northwindlabs.io", "Northwind and Acme", "Hi Sam, we met at the infrastructure meetup. We're building something that would fit well next to billing-service. Open to a short call?", "READ"],
  [70, "Dr. Amari's office", "frontdesk@amaridental.com", `Appointment confirmed: ${ahead(8)}, 8:30 AM`, `Your cleaning with Dr. Amari is confirmed for ${ahead(8, { weekday: "long" })} at 8:30 AM. 2100 Webster St, Suite 310. Please arrive 10 minutes early.`, "CATEGORY_UPDATES"],
  [1900, "Lena Ortiz", "lena.ortiz@gmail.com", "Cabin keys", "The keys for the Truckee cabin are in the lockbox by the side door. The code is on the fridge magnet. Can you bring firewood?"],
]

const SENT = [
  [28, "Nina Alvarez <nina@acme.co>", "Offsite budget", "Hi Nina, I'll send you the offsite budget by Tuesday. Can you confirm the headcount before then?"],
  [96, "Oscar Lind <oscar@lindprint.com>", "Business cards quote", "Hi Oscar, could you send me a quote for 250 cards on the thick stock? Thanks, Sam"],
]

const LINEAR = [
  ["ENG-412", "Webhook retry fires twice when Stripe is slow", "In Progress", "started", 2, 2],
  ["ENG-398", "Add 45 day payment terms to invoices", "Todo", "unstarted", 3, 8],
  ["ENG-377", "Move the nightly report to the new queue", "Todo", "unstarted", 4, -3],
  ["DES-88", "Empty states for the billing page", "Backlog", "backlog", 4, undefined],
]
const GITHUB = [
  ["acme/billing-service", 214, "Retry failed webhooks with backoff", "theo", 5, true, "failure"],
  ["acme/billing-service", 209, "Drop the legacy invoice table", "dana", 26, true, "success"],
  ["acme/site", 88, "New pricing page", "nina", 50, true, "success"],
  ["acme/billing-service", 211, "Net 45 terms", "karan", 30, false, "failure"],
]
export const SLACK = [
  [1.2, "theo", "eng", "C0ENG", "<@U0ME> can you look at the webhook retry before the release? It blocks the Wednesday cut"],
  [4.5, "nina", "offsite-2027", "C0OFF", "<@U0ME> do we have a headcount for the offsite yet?"],
]

/** `mailbox`: "usual" is about 13 emails a day and 500 old ones; "huge" keeps every old one, more than Remy reads in one go. */
export async function makeWorld(now = Date.now(), mailbox = "usual") {
  const require = createRequire(join(realpathSync(join(repo, "brain/node_modules/wrangler")), "package.json"))
  const out = join(cache, "world.mjs")
  mkdirSync(cache, { recursive: true })
  await require("esbuild").build({ entryPoints: [join(repo, "brain/evals/world.ts")], bundle: true, platform: "node", format: "esm", outfile: out, external: ["cloudflare:*"], logLevel: "error" })
  const { World, CATALOG } = await import(out + "?" + now)
  const world = new World(now)
  const people = /priya|jordan|maya|alex|dana|greg|linda|sam@ortiz|karan/i
  world.gmail.all = world.gmail.all.filter((mail) => !(people.test(mail.sender) && mail.at > now - 12 * DAY) && !/kalshi|cars\.com/.test(mail.from) && !mail.labelIds.includes("SENT"))
  for (const mail of world.gmail.all) if (mail.at > now) mail.at = now - (mail.at - now) % (6 * HOUR) - 60_000, mail.messageTimestamp = new Date(mail.at).toISOString()
  let recent = 0, older = 0
  const every = mailbox === "huge" ? 1 : Math.ceil(world.gmail.all.filter((mail) => mail.at < now - 15 * DAY).length / 500)
  world.gmail.all = world.gmail.all.filter((mail) => mail.at < now - 15 * DAY ? older++ % every === 0 : recent++ % 5 === 0)
  let id = 0x3f0
  const thread = new Map()
  const add = (hours, sender, to, subject, body, labels) => {
    const messageId = "19b4c1d2e3f40" + (id++).toString(16)
    const key = subject.replace(/^Re: /, "")
    if (!thread.has(key)) thread.set(key, messageId)
    const at = now - hours * HOUR
    world.gmail.all.push({ messageId, threadId: thread.get(key), sender, to, subject, labelIds: labels, messageTimestamp: new Date(at).toISOString(), at, body, from: /<([^>]+)>/.exec(sender)?.[1] ?? sender, curated: true })
  }
  for (const [hours, name, email, subject, body, label] of MAIL) add(hours, name + " <" + email + ">", ME.email, subject, body, ["INBOX", ...(label === "READ" ? [] : ["UNREAD"]), ...(label === "CATEGORY_UPDATES" ? [label] : ["CATEGORY_PERSONAL", ...(label && label !== "READ" ? [label] : [])])].filter((one, at, all) => all.indexOf(one) === at))
  add(25, ME.name + " <" + ME.email + ">", "Marcus Bell <marcus@northwindlabs.io>", "Re: Northwind and Acme", "Hi Marcus, sure. When are you free next week?", ["SENT"])
  for (const [hours, to, subject, body] of SENT) add(hours, ME.name + " <" + ME.email + ">", to, subject, body, ["SENT"])
  world.gmail.all.sort((a, b) => b.at - a.at)
  world.gmail.inbox = world.gmail.all.filter((mail) => mail.labelIds.includes("INBOX"))
  world.gmail.spam = world.gmail.all.filter((mail) => mail.labelIds.includes("SPAM"))
  const day = (offset) => new Date(now + offset * DAY).toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" })
  for (const issue of world.linear.issues) if (issue.assignee === "me") issue.assignee = "dana"
  world.linear.issues.unshift(...LINEAR.map(([identifier, title, state, stateType, priority, due], at) => ({ id: "lin_sam_" + at, identifier, title, team: identifier.split("-")[0], state, stateType, priority, createdAt: new Date(now - 9 * DAY).toISOString(), updatedAt: new Date(now - at * HOUR).toISOString(), assignee: "me", labels: [], ...(due === undefined ? {} : { dueDate: day(due) }) })))
  world.github.items = GITHUB.map(([repo, number, title, author, hours, review, ci], at) => ({ id: 910_000 + at, repo, number, title, pr: true, state: "open", author, reviewRequested: review, updated: now - hours * HOUR, ci, labels: [] }))
  return { world, CATALOG }
}

export function macPlanner(now = Date.now()) {
  const start = new Date(new Date(now).toLocaleDateString("en-US", { timeZone: "America/Los_Angeles" }) + " 00:00:00 GMT-0800").getTime()
  const at = (day, hour, minute = 0) => start + day * DAY + hour * HOUR + minute * 60_000
  return {
    calendars: [{ id: "mac:home", name: "Home", account: "iCloud", color: "#1badf8", default: true }, { id: "mac:family", name: "Family", account: "iCloud", color: "#ff2968" }],
    events: [
      { id: "mac:gym", calendar: "mac:home", title: "Gym with Theo", start: at(1, 7), end: at(1, 8), place: "Dogpatch Boulders" },
      { id: "mac:eve", calendar: "mac:family", title: "Christmas Eve at Mom’s", start: at(3, 17), end: at(3, 21), place: "48 Alder Ln, San Mateo" },
    ],
    lists: [{ id: "mac:reminders", name: "Reminders", account: "iCloud", default: true }],
    tasks: [{ id: "mac:pie", list: "mac:reminders", title: "Order the pie", due: at(1, 12) }, { id: "mac:passport", list: "mac:reminders", title: "Renew passport", due: at(9, 9) }],
  }
}
