import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, test } from "node:test"
import { setClock } from "../lib/clock.mjs"
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"

const dir = mkdtempSync(join(tmpdir(), "remy-rig-"))
let rig, me
const start = async (options) => { rig = await startRig({ dir, ...options }); me = await person(rig) }
const stop = async () => { await me?.close(); await rig?.stop(); me = rig = undefined }
after(stop)

test("paused, Remy takes no request; resumed, it answers again", async () => {
  await start({ connected: ["googlecalendar"] })
  await me.sees("Design review", 20_000)
  await me.click("Pause Remy")
  await me.sees("Paused")
  await assert.rejects(me.ask("What's on my calendar tomorrow?", { wait: 2_000 }), /didn't answer/)
  assert.equal(rig.mac.connected, false)
  await me.click("Resume Remy")
  assert.match((await me.ask("What's on my calendar tomorrow?")).text, /Lunch with Jordan/)
})

test("an answer belongs to the question that was asked, even with an earlier one still running", async () => {
  rig.model.override = (body) => JSON.stringify(body.input).includes("Second question") ? "Second answer" : "First answer"
  rig.model.thinks = 2_500
  try {
    const first = me.ask("First question")
    await new Promise((done) => setTimeout(done, 1_000))
    const answers = await Promise.all([first, me.ask("Second question")])
    assert.deepEqual(answers.map(({ text }) => text), ["First answer", "Second answer"])
  } finally { rig.model.override = undefined; rig.model.thinks = 900 }
})

test("starting again on the same folder finds the accounts and what was sent", async () => {
  rig.services.connect(rig.account, "gmail")
  rig.services.deliver({ from: "Priya Shah <priya.shah@acme.co>", subject: "Board call at 4", body: "Can you join?" })
  await stop()
  await start()
  assert.ok(rig.services.active(rig.account, "gmail"))
  assert.ok(rig.services.world.gmail.all.some(({ subject }) => subject === "Board call at 4"))
  await me.sees("Design review", 20_000)
  assert.deepEqual(me.errors, [])
})

test("apps whose items are on screen say they were checked", async () => {
  await stop()
  rig = await startRig({ connected: ["gmail", "googlecalendar", "slack", "github", "linear"] })
  me = await person(rig)
  await me.sees("Design review", 20_000)
  await me.sees("5 accounts healthy", 20_000)
  await me.click("5 accounts healthy")
  await me.sees("Manage apps")
  assert.doesNotMatch(await me.text(), /Not checked/)
})

test("an event about to start keeps its guests inside its card", async () => {
  await stop()
  // Late morning, so twelve minutes from now is still today whenever this runs.
  setClock()
  rig = await startRig({ connected: ["googlecalendar"] })
  const review = rig.services.world.events.find(({ summary }) => summary === "Design review")
  review.start = Date.now() + 12 * 60_000
  review.end = review.start + 3_600_000
  rig.services.world.events.splice(0, Infinity, review)
  me = await person(rig)
  await me.sees(/Maya, Priya and 2 others/, 20_000)
  assert.deepEqual(await me.page.evaluate(() => {
    const card = document.querySelector(".day-next [data-press-row]")
    const edge = card.getBoundingClientRect().right
    return [...card.querySelectorAll("*")].filter((part) => part.getBoundingClientRect().right > edge).map((part) => part.textContent)
  }), [])
})

for (const [how, brainVars] of [["as shipped", {}], ["with request receipts on", { REQUEST_RECEIPTS: "on", PC_SIGN_IN: "on" }]]) test("Stop ends a request at once, " + how, async (t) => {
  await stop()
  rig = await startRig({ connected: ["googlecalendar"], brainVars })
  me = await person(rig)
  await me.sees("Design review", 20_000)
  assert.equal(rig.mac.features.includes("request.receipts.v1"), "REQUEST_RECEIPTS" in brainVars)
  rig.model.thinks = 6_000
  const question = "Plan tomorrow"
  const from = rig.mac.pageFrames.length
  const respond = rig.model.respond
  const { promise: working, resolve: started } = Promise.withResolvers()
  t.mock.method(rig.model, "respond", (body, ...rest) => {
    const reply = respond(body, ...rest)
    if (JSON.stringify(body.input)?.includes(question)) started(true)
    return reply
  })
  const answer = me.ask(question)
  assert.equal(await Promise.race([working, answer]), true, "Remy answered before Stop")
  const asked = rig.mac.pageFrames.slice(from).find(({ to, message }) => to === "mac" && message.type === "request" && message.text === question)?.message.id
  assert.ok(asked, "No request from the page for Plan tomorrow")
  const pressed = Date.now()
  rig.mac.receive({ type: "stop", id: "rig-stop", run: asked })
  assert.match((await answer).text, /^Okay, I stopped/)
  assert.ok(Date.now() - pressed < 2_000)
})
