import assert from "node:assert/strict"
import { after, afterEach, before, test } from "node:test"
import { storeModel } from "../lib/phone.mjs"
import { startRig } from "../rig.mjs"

const HIM = "+14157362199", STORE = "+14157362150", PIN = "482913"
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))
async function until(find, why, ms = 15_000) {
  for (const started = Date.now(); Date.now() - started < ms; await sleep(20)) {
    const found = await find()
    if (found) return found
  }
  throw new Error("never happened: " + why)
}

let rig, twilio, live
const logs = []
const fromBrain = (type, since = 0) => rig.mac.frames.slice(since).filter((frame) => frame.to === "mac" && frame.message.type === type).map((frame) => frame.message)
const turns = () => fromBrain("turn").map((frame) => frame.turn)
const newest = (id) => fromBrain("phone.call").filter((frame) => frame.call.id === id).at(-1)?.call
async function ask(message) {
  const id = "rig-" + Math.random()
  rig.mac.write({ ...message, id })
  return until(() => rig.mac.frames.find((frame) => frame.to === "mac" && frame.message.id === id && ["phone", "phone.call", "error"].includes(frame.message.type))?.message, message.type)
}
/** A window shows him the call Remy is about to make, as Home does. */
async function shows(since) {
  const { id } = await until(() => fromBrain("phone.call", since).find((frame) => frame.call.state === "starting")?.call, "the call shown before it's dialed")
  return (await ask({ type: "phone.call.shown", call: id })).call
}
/** He calls Remy, types his PIN and hears it answer. */
async function talking() {
  const call = await twilio.dial(HIM)
  await call.connected()
  const starting = live.next()
  await sleep(300)
  call.type(PIN)
  const voice = await starting
  await voice.say("Hey, it's Remy. What's up?")
  await until(() => call.heard.some((one) => one.by === "remy"), "Remy's greeting")
  return { call, voice }
}
async function answered(voice, words) {
  const id = voice.hears(words)
  return until(() => voice.told(id), "an answer to “" + words + "”")
}

before(async () => {
  rig = await startRig({ connected: ["gmail", "googlecalendar"], phone: true, log: (line) => { logs.push(line); if (process.env.REMY_RIG_LOG) process.stderr.write((performance.now() / 1000).toFixed(2) + " " + line.slice(0, 300) + "\n") } })
  ;({ twilio, live } = rig.phone)
  await until(() => rig.mac.features, "the connection")
  assert.ok(rig.mac.features.includes("phone.v1"), "the app he has today shows the phone")
})
afterEach(async () => {
  live.down = false
  rig.model.override = undefined
  for (const call of twilio.calls.values()) if (!call.ended) await call.hangUp()
})
after(() => rig?.stop())

test("before he sets a number and PIN, nobody gets past hello", async () => {
  const call = await twilio.dial(HIM)
  await call.over
  assert.match(call.said, /AI assistant.*can't take calls from this number/)
  assert.equal(live.sessions.length, 0)
})

test("he sets it up in the app, and the PIN never comes back", async () => {
  const reply = await ask({ type: "phone.set", changes: { owner_number: HIM, pin: PIN, owner_name: "Sam Rivera", callback_number: HIM, calls_for_you: true, day_minutes: 240 } })
  assert.equal(reply.type, "phone", JSON.stringify(reply))
  assert.equal(reply.phone.pin_set, true)
  assert.equal(JSON.stringify(rig.mac.frames.filter((frame) => frame.to === "mac")).includes(PIN), false)
})

test("the readiness check goes through the deployed secrets and reaches the voice, and only for Twilio's signature", async () => {
  const at = rig.cloud.url + "/v1/phone/check"
  const good = await twilio.post(at, {})
  assert.deepEqual(JSON.parse(good.text), { number: twilio.account.number, voice: "ready", owner_number_set: true, pin_set: true, calls_for_you: true })
  assert.equal((await twilio.post(at, {}, { token: "f".repeat(32) })).status, 403)
})

test("he calls, types his PIN, and the answer comes from his own calendar and lands in the thread", async () => {
  const { call, voice } = await talking()
  const text = await answered(voice, "What's on my calendar tomorrow?")
  assert.match(text, /Lunch with Jordan/)
  await call.hangUp()
  const done = await until(() => fromBrain("phone.call").at(-1)?.call.state === "done" && fromBrain("phone.call").at(-1).call, "the call to be written up")
  assert.equal(done.outcome, "answered")
  await until(() => turns().some((turn) => turn.who === "remy" && /^Phone call, 1 min/.test(turn.text)), "the call in the thread")
  assert.ok(turns().some((turn) => turn.who === "you" && turn.text === "What's on my calendar tomorrow?"))
  const { call: detail } = await ask({ type: "phone.call.get", call: done.id })
  assert.ok(detail.transcript.some((line) => line.who === "you" && /calendar tomorrow/.test(line.text)))
})

test("nothing the caller says leaves before the PIN, and a wrong PIN stops there", async () => {
  const before = live.sessions.length
  const call = await twilio.dial(HIM)
  await call.connected()
  call.talk(600)
  await sleep(400)
  for (let i = 0; i < 3; i++) { call.type("999222"); await sleep(400) }
  await call.over
  assert.match(call.said, /PIN isn't right/)
  assert.equal(live.sessions.length, before)
})

test("an email asked for on a call goes out only after a spoken yes", async () => {
  const { call, voice } = await talking()
  const asked = await answered(voice, "Reply to Dana saying Both changes are fine, please send it")
  assert.match(asked, /Ask him exactly this/)
  assert.match(asked, /dana@acme\.co|Dana/)
  assert.equal(rig.services.outbox.length, 0)
  assert.match(await answered(voice, "Yes, send it"), /Sent/i)
  assert.deepEqual(rig.services.outbox.map(({ to }) => to), ["dana@acme.co"])
  await call.hangUp()
})

test("talking over Remy cuts it off, and a slow app is admitted to, not hidden", async () => {
  const { call, voice } = await talking()
  void voice.say("Here is a long answer that goes on and on. ".repeat(8))
  await until(() => call.heard.at(-1)?.ms > 3_000, "a long answer playing")
  call.talk(1_000)
  await until(() => call.cleared.length, "Remy to stop")
  const stopped = call.cleared[0].at - call.talkingSince
  assert.ok(stopped < 250, "stopped after " + stopped + " ms")
  const heal = rig.fault("GOOGLECALENDAR_EVENTS_LIST", { delay: 11_000 })
  const id = voice.hears("What's on my calendar tomorrow?")
  await until(() => /Still working/.test(voice.told(id)), "word that it's slow", 14_000)
  await until(() => /Lunch with Jordan/.test(voice.told(id)), "the answer", 20_000)
  heal()
  await call.hangUp()
})

test("a noisy line doesn't cut Remy off, and he still can", async () => {
  const { call, voice } = await talking()
  call.noise = Buffer.from(Array.from({ length: 160 }, (_, i) => (i % 2 ? 0xe8 : 0x68))).toString("base64")
  await sleep(1_500)
  void voice.say("Here is a long answer that goes on and on. ".repeat(8))
  await until(() => call.heard.at(-1)?.ms > 3_000, "a long answer playing")
  assert.equal(call.cleared.length, 0)
  call.talk(600)
  await until(() => call.cleared.length, "Remy to stop")
  await call.hangUp()
})

test("Remy calls him when he presses Call me now: a key and his PIN get him in, and voicemail hears nothing of his", async () => {
  const before = live.sessions.length
  const reply = await ask({ type: "phone.ring" })
  assert.equal(reply.type, "phone.call", JSON.stringify(reply))
  const call = twilio.last(HIM)
  await call.connected()
  assert.match(call.said, /it's Remy, your AI assistant\. Press any key, then type your PIN/)
  await sleep(300)
  assert.equal(live.sessions.length, before, "whoever picked up gets nothing before the PIN")
  const starting = live.next()
  call.type(PIN)
  const voice = await starting
  assert.match(await answered(voice, "What's on my calendar tomorrow?"), /Lunch with Jordan/)
  await call.hangUp()
  await until(() => newest(reply.call.id)?.state === "done", "the call to end")
  twilio.answers(() => "voicemail")
  const sessions = live.sessions.length
  await ask({ type: "phone.ring" })
  const missed = twilio.last(HIM)
  await missed.over
  assert.equal(live.sessions.length, sessions)
  assert.doesNotMatch(missed.said, /Jordan|calendar|Dana/)
  twilio.answers(() => "pickup")
})

test("losing the voice, then the sound, keeps the same call and what was said", async () => {
  const { call, voice } = await talking()
  await answered(voice, "What's on my calendar tomorrow?")
  const next = live.next()
  voice.drop()
  const second = await next
  assert.match(JSON.stringify(second.start.input), /calendar tomorrow/)
  assert.match(JSON.stringify(second.start.input), /Sorry, I'm back/)
  const third = live.next()
  call.dropSound()
  const back = await third
  await call.connected()
  assert.match(await answered(back, "What's on my calendar tomorrow?"), /Lunch with Jordan/)
  assert.equal(call.ended, undefined)
  await call.hangUp()
})

test("when the voice can't start he's told in words, and the call ends", async () => {
  live.down = true
  const call = await twilio.dial(HIM)
  await call.connected()
  await sleep(300)
  call.type(PIN)
  await Promise.race([call.over, sleep(25_000)])
  assert.match(call.said, /lost my voice connection/)
})

const typed = (text) => rig.mac.receive({ type: "request", id: "typed-" + Math.random(), text })
const isOpen = () => { const hour = Number(new Date().toLocaleString("en-US", { timeZone: "America/Los_Angeles", hour: "numeric", hourCycle: "h23" })); return hour >= 9 && hour < 20 }

test("he asks for a store to be called: he sees it first, it says what it is, works the menu, and reports back", { skip: !isOpen() && "Remy only calls stores from 9 to 8 in San Francisco" }, async () => {
  storeModel(rig, [
    { after: /tools press 2/, tool: "press_keys", args: { digits: "2" } },
    { after: /seventy nine dollars/, tool: "finish", args: { outcome: "answered", summary: "They have three DeWalt 20V chargers at $79 and will hold one until 6 PM under Sam.", follow_ups: ["Pick it up before 6 PM"] } },
  ])
  const since = rig.mac.frames.length
  const starting = live.next(30_000)
  const started = Date.now()
  typed("Call Cole Hardware on 4th and see if they have a DeWalt 20V charger")
  const shown = await shows(since)
  assert.deepEqual([shown.who, shown.number, shown.purpose], ["Cole Hardware, 4th Street", STORE, "ask if you have a DeWalt 20V charger in stock"])
  assert.equal(twilio.last(STORE), undefined, "not dialed while he can still stop it")
  const call = await until(() => twilio.last(STORE), "the call to the store", 20_000)
  assert.ok(call.startedAt - started > 7_000)
  assert.equal(call.limit, 600)
  const voice = await starting
  assert.match(call.said, /^Hi, I'm Remy, an AI assistant calling for Sam Rivera\. This call is being transcribed\. I'm calling to ask if you have a DeWalt 20V charger in stock\. Is it okay to continue\?/)
  assert.doesNotMatch(JSON.stringify(voice.start), /Lunch with Jordan|calendar|dana@/i, "the voice on a store call knows nothing else of his")
  voice.hears("For paint press 1, for tools press 2")
  await until(() => call.pressed.includes("2"), "the menu key")
  voice.hears("Tools, this is Ray. Yes, three, seventy nine dollars, I can hold one till six")
  await call.over
  assert.match(call.said, /You can reach Sam Rivera at 4 1 5/)
  await until(() => turns().some((turn) => /three DeWalt 20V chargers at \$79/.test(turn.text) && /Pick it up before 6 PM/.test(turn.text)), "the result in the thread")
  assert.equal(newest(shown.id).outcome, "answered")
})

test("asked for on a phone call, a store is called only after Remy has said who it calls and why", { skip: !isOpen() && "Remy only calls stores from 9 to 8 in San Francisco" }, async () => {
  storeModel(rig, [{ after: /seventy nine dollars/, tool: "finish", args: { outcome: "answered", summary: "They have three at $79.", follow_ups: [] } }], { who: "Mission Tools", number: "(415) 736-2151" })
  const placed = twilio.placed.length
  const { call: his, voice } = await talking()
  const starting = live.next(60_000)
  voice.hears("Call Mission Tools and see if they have a DeWalt 20V charger")
  await until(() => voice.appends.some((one) => /about to call Mission Tools at 4 1 5, 7 3 6, 2 1 5 1/.test(one.content)), "Remy to tell him")
  assert.equal(twilio.placed.length, placed, "not dialed while he can still stop it")
  const store = await starting
  store.hears("Yes, three, seventy nine dollars")
  await until(() => voice.appends.some((one) => /They have three at \$79/.test(one.content)), "the result on his call", 30_000)
  assert.equal(his.ended, undefined)
})

test("someone who says no is let go, nothing they said is kept, and Remy won't call them again", { skip: !isOpen() && "Remy only calls stores from 9 to 8 in San Francisco" }, async () => {
  storeModel(rig, [{ after: /take us off your list/, tool: "finish", args: { outcome: "declined", summary: "", follow_ups: [] } }])
  const since = rig.mac.frames.length
  const starting = live.next(30_000)
  typed("Call Cole Hardware on 4th and see if they have a DeWalt 20V charger")
  await shows(since)
  const voice = await starting
  const call = twilio.last(STORE)
  voice.hears("No, I don't talk to robots, take us off your list")
  await call.over
  const done = await until(() => fromBrain("phone.call", since).find((frame) => frame.call.outcome === "declined" && frame.call.state === "done")?.call, "the end")
  const { call: detail } = await ask({ type: "phone.call.get", call: done.id })
  assert.deepEqual(detail.transcript, [])
  const placed = twilio.placed.length
  typed("Call Cole Hardware on 4th and see if they have a DeWalt 20V charger")
  await sleep(11_000)
  assert.equal(twilio.placed.length, placed)
})

test("a call no window shows waits for his tap, and Stop in Chat drops it", { skip: !isOpen() && "Remy only calls stores from 9 to 8 in San Francisco" }, async () => {
  storeModel(rig, [], { who: "Mission Tools", number: "(415) 736-2151" })
  const since = rig.mac.frames.length
  typed("Call Mission Tools, the one near Cole Hardware, and see if they have a DeWalt 20V charger")
  const waiting = await until(() => fromBrain("phone.call", since).find((frame) => frame.call.state === "asking")?.call, "the call to wait for him")
  const placed = twilio.placed.length
  typed("Stop the call")
  await until(() => newest(waiting.id)?.state === "cancelled", "the call to be dropped")
  assert.equal((await ask({ type: "phone.call.answer", call: waiting.id, yes: true, action: waiting.action })).error, "gone")
  assert.equal(twilio.placed.length, placed)
})

test("a forged, altered or replayed request from outside changes nothing", async () => {
  const at = rig.cloud.url + "/v1/phone/"
  const call = [...twilio.calls.values()].find((one) => one.direction === "inbound" && one.answeredAt)
  const params = call.params()
  const sessions = live.sessions.length
  assert.equal((await twilio.post(at + "voice", params, { token: "0".repeat(32) })).status, 403)
  assert.equal((await twilio.post(at + "voice", { ...params, From: "+12127362100" }, { signature: twilio.sign(at + "voice", params) })).status, 403)
  assert.equal((await fetch(at + "voice", { method: "POST", body: new URLSearchParams(params) })).status, 403)
  const replay = await twilio.post(at + "voice", params)
  assert.doesNotMatch(replay.text, /Stream/)
  assert.equal(live.sessions.length, sessions)
})

test("nothing said, typed or dialed is in the logs, and the voice never refused a message", () => {
  const written = logs.filter((line) => line.startsWith("worker ")).join("\n")
  for (const secret of [PIN, HIM, STORE, "DeWalt", "Lunch with Jordan", twilio.account.token]) assert.equal(written.includes(secret), false, secret)
  assert.deepEqual(live.refused, [])
})
