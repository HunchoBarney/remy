/** One step of upgrade.mjs, in its own process because the Brain, jarvis-keys and Home it runs are chosen when it starts. */
import { existsSync, globSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"

const [dir, name, ...does] = process.argv.slice(2)
const noteFile = join(dir, "expected.json")
const expected = existsSync(noteFile) ? JSON.parse(readFileSync(noteFile, "utf8")) : { said: [], facts: [], tasks: [], bots: [], events: [], mutes: [], done: [], pins: [], notes: [] }
const wait = (ms) => new Promise((done) => setTimeout(done, ms))
const problems = []
const check = (ok, what) => { if (!ok) problems.push(what) }

const apps = ["gmail", "googlecalendar", "slack", "linear", "github"]
const workerLog = []
const rig = await startRig({ dir, owner: true, connected: does.includes("use") && !existsSync(noteFile) ? apps : [], log: (line) => { if (line.startsWith("worker ")) workerLog.push(line) } })
rig.model.thinks = 200
const me = await person(rig)
me.page.setDefaultTimeout(10_000)
/** Sends a window message and waits for the Brain's own answer, slowly enough for its limit of 60 a minute. */
const ask = async (message, limit = 20_000) => {
  await wait(1_050)
  const id = "check-" + crypto.randomUUID()
  rig.mac.receive({ ...message, id })
  for (const started = Date.now(); Date.now() - started < limit; await wait(20)) {
    const reply = rig.mac.frames.find((one) => one.to === "mac" && one.message.id === id)?.message
    if (reply?.type === "error") problems.push(message.type + " refused: " + reply.error)
    if (reply) return reply
  }
  throw new Error("Nothing answered " + message.type)
}
/** The whole chat: the Brain gives at most 50 turns at a time. */
const chat = async () => {
  const turns = []
  for (let more = true; more;) {
    const page = await ask({ type: "history.get", ...(turns.length ? { before: turns[0].id } : {}) })
    turns.unshift(...page.turns)
    more = page.more && page.turns.length > 0
  }
  return turns
}
const tag = name.replace(/\W+/g, "-")

async function look() {
  for (let tries = 0; !rig.mac.features && tries < 200; tries++) await wait(50)
  check(rig.mac.features, "never connected")
  const history = await chat()
  for (const text of expected.said) check(history.some((turn) => turn.text === text), "chat lost: " + text)
  const memory = await ask({ type: "memory.list" })
  for (const text of expected.facts) check(memory.facts.some((fact) => fact.text.includes(text)), "memory lost: " + text)
  const tasks = await ask({ type: "tasks.get" }, 15_000)
  for (const { title, done } of expected.tasks) check(tasks.tasks?.some((task) => task.title === title && Boolean(task.done) === done), "task lost or changed: " + title)
  const bots = await ask({ type: "bots.get" })
  for (const bot of expected.bots) check(bots.bots.some((one) => one.name === bot), "bot lost: " + bot)
  const connections = await ask({ type: "apps.list" }, 15_000)
  for (const app of apps) check(connections.apps.some((one) => one.slug === app && one.status === "connected"), "not connected: " + app)
  const mutes = await ask({ type: "feed.mutes" })
  for (const id of expected.mutes) check(mutes.senders.some((one) => one.id === id), "mute lost: " + id)
  const feed = await ask({ type: "feed.get" }, 20_000)
  check(feed.items?.length > 0, "Home's list is empty")
  for (const id of expected.done) check(!feed.items.some((item) => item.id === id), "came back after Done: " + id)
  const quick = rig.mac.pageFrames.filter(({ message }) => message.type === "quick").at(-1)?.message.items ?? []
  for (const text of expected.pins) check(quick.some((item) => item.text === text && item.pinned), "quick action lost: " + text)
  const notes = rig.mac.notes({ session: rig.mac.notesSession, request: { op: "list" } }).notes
  for (const title of expected.notes) check(notes.some((note) => JSON.stringify(note).includes(title)), "note lost: " + title)
  const now = Date.now()
  const calendar = await ask({ type: "calendar.get", from: now, to: now + 5 * 86_400_000 }, 15_000)
  for (const title of expected.events) check(calendar.events?.some((event) => event.title === title), "event lost: " + title)
  const settings = await ask({ type: "suggestions.settings" })
  if (expected.briefAt) check(settings.brief_at === expected.briefAt, "brief time lost: " + settings.brief_at)
  check(me.errors.length === 0, "the page logged: " + me.errors.join(" | ").slice(0, 500))
}

async function use() {
  await me.go("Chat")
  const plan = await me.ask("What's on my calendar tomorrow?")
  check(/Lunch with Jordan/.test(plan.text), "wrong calendar answer: " + plan.text)
  const fact = "coffee number " + tag
  await me.ask("Remember that my favourite is " + fact)
  const sent = rig.services.outbox.length
  await me.ask("Reply to Jordan saying See you there " + tag)
  check(rig.services.outbox.length === sent, "sent before a yes")
  await me.ask("yes")
  check(rig.services.outbox.length === sent + 1 && rig.services.outbox.at(-1).to.includes("jordan.lee"), "not sent after a yes")
  await me.ask("Reply to Jordan saying Not this time " + tag)
  await me.ask("no")
  check(rig.services.outbox.length === sent + 1, "sent after a no")
  await me.ask("yes")
  check(rig.services.outbox.length === sent + 1, "a later yes sent what he had turned down")
  const history = await chat()
  expected.said = history.map((turn) => turn.text)
  expected.facts.push(fact)
  for (const [title, done] of [["Buy film " + tag, false], ["Return the drill " + tag, true]]) {
    const made = await ask({ type: "tasks.create", task: { list: "remy", title } }, 15_000)
    const task = made.tasks?.find((one) => one.title === title)
    check(task, "task not made: " + title)
    if (done && task) await ask({ type: "tasks.complete", task: task.id, done: true }, 15_000)
    expected.tasks.push({ title, done })
  }
  await ask({ type: "bots.change", command: { op: "save", bot: { name: "Bot " + tag, avatar: 1, instructions: "Say hello", trigger: "manual", tasks: "off", calendar: "off", confirmRun: true } } })
  const bots = await ask({ type: "bots.get" })
  const mine = bots.bots.find((bot) => bot.name === "Bot " + tag)
  check(mine, "bot not made")
  if (mine) expected.bots.push(mine.name)
  await ask({ type: "quick.pin", text: "What's on my calendar tomorrow?", pinned: true })
  expected.pins = ["What's on my calendar tomorrow?"]
  const feed = await ask({ type: "feed.get" }, 20_000)
  const one = feed.items.find((item) => item.app === "gmail" && item.from?.id && !/jordan/i.test(item.from.name) && !expected.mutes.includes(item.from.id))
  if (one) { await ask({ type: "feed.act", item: one.id, action: "done" }, 15_000); expected.done.push(one.id) }
  const mute = feed.items.find((item) => item.from?.id && item.id !== one?.id)
  if (mute) { await ask({ type: "feed.act", item: mute.id, action: "mute" }, 15_000); expected.mutes.push(mute.from.id) }
  const start = Math.floor(Date.now() / 3_600_000) * 3_600_000 + 50 * 3_600_000
  const title = "Dentist " + tag
  await ask({ type: "calendar.create", event: { calendar: "remy", title, start, end: start + 3_600_000 } }, 15_000)
  expected.events.push(title)
  expected.briefAt = "0" + (5 + expected.bots.length % 4) + ":15"
  await ask({ type: "suggestions.settings", on: true, brief_at: expected.briefAt })
  rig.mac.notes({ session: rig.mac.notesSession, request: { op: "save", note: { id: crypto.randomUUID(), title: "Note " + tag, body: "Kept on this Mac", version: 0 } } })
  expected.notes.push("Note " + tag)
}

try {
  if (existsSync(noteFile)) await look()
  if (does.includes("use")) { await use(); await me.shot(tag) ; await look() }
} catch (error) { problems.push(error.stack) }
await me.close()
await rig.stop()
writeFileSync(noteFile, JSON.stringify(expected))
const tables = {}
for (const file of globSync(join(dir, "cloud/**/*.sqlite"))) {
  if (file.endsWith("metadata.sqlite")) continue
  const db = new DatabaseSync(file, { readOnly: true })
  const kind = file.split("/").at(-2)
  for (const { name: table, sql } of db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table'").all()) {
    if (table.startsWith("sqlite_")) continue
    const n = db.prepare(`SELECT count(*) AS n FROM "${table}"`).get().n
    const key = kind + "/" + table
    tables[key] = { rows: (tables[key]?.rows ?? 0) + Number(n), columns: db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all().map((c) => c.name).join(",") }
  }
  db.close()
}
const loud = workerLog.filter((line) => /^worker (error|warn)/.test(line))
writeFileSync(join(dir, "result-" + tag + ".json"), JSON.stringify({ name, problems, features: rig.mac.features, tables, loud }, null, 1))
console.log((problems.length ? "✖ " : "✔ ") + name + problems.map((one) => "\n    " + one).join(""))
process.exit(problems.length ? 1 : 0)
