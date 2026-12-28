import assert from "node:assert/strict"
import { createHash, randomBytes, randomUUID } from "node:crypto"
import { after, before, test } from "node:test"
import { setTimeout as sleep } from "node:timers/promises"
import { startRig } from "../rig.mjs"

// A computer that only runs work, joining a home and doing a run, over the real Workers.

let rig, WebSocket
before(async () => { rig = await startRig({ core: true, brainVars: { RIG_SCRIPTED_WORK: "on", RUNNERS: "on" } }); WebSocket = rig.cloud.require("ws").WebSocket })
after(() => rig?.stop())

const until = async (what, find) => {
  for (const end = Date.now() + 10_000; Date.now() < end; await sleep(20)) { const found = await find(); if (found) return found }
  throw new Error("Never: " + what)
}
/** What his Mac asks the Brain, and the answer. */
const ask = async (message) => {
  const id = randomUUID()
  rig.mac.write({ ...message, id })
  return (await until(message.type, () => rig.mac.frames.find(({ to, message }) => to === "mac" && message.id === id))).message
}
const change = async (command) => { const reply = await ask({ type: "core.change", key: randomUUID(), command }); assert.equal(reply.type, "core", JSON.stringify(reply)); return reply }
const objects = async (kind) => (await ask({ type: "core.get", query: { op: "list", kind } })).changes.map(({ object }) => object)

const join = (body) => fetch(rig.cloud.url + "/v1/runner/join", { method: "POST", body: JSON.stringify(body) }).then(async (reply) => ({ status: reply.status, ...(await reply.json()) }))
const fresh = () => { const secret = randomBytes(32).toString("base64url"); return { secret, key: createHash("sha256").update(secret).digest("hex") } }

/** The computer's end of the socket. */
async function connect(token) {
  const socket = new WebSocket(rig.cloud.url.replace("http", "ws") + "/v1/runner", { headers: { authorization: "Bearer " + token } })
  const heard = []
  const it = { socket, heard, closed: undefined, say: (message) => socket.send(JSON.stringify(message)), hears: (what, fits) => until(what, () => heard.find(fits)) }
  socket.on("message", (data) => heard.push(String(data) === "pong" ? { type: "pong" } : JSON.parse(data)))
  socket.on("close", (code) => { it.closed = code })
  await new Promise((done, fail) => { socket.on("open", done); socket.on("error", fail) })
  return it
}
const hello = (runs = []) => ({ type: "runner.hello", name: "His PC", engines: ["codex"], parallel: 2, folders: [], runs })

test("a computer joins with a code, does a run, survives a restart of its link, and can be taken away", async () => {
  await until("the Brain's offer", () => rig.mac.frames.some(({ message }) => message.type === "features" && message.types.includes("runners")))
  const wrong = await join({ code: "AAAA-BBBB-CCCC", name: "His PC", kind: "pc", key: fresh().key })
  assert.deepEqual([wrong.status, wrong.error], [404, "unknown_code"])
  const { code } = await ask({ type: "runners.invite" })
  assert.match(code, /^\w{4}-\w{4}-\w{4}$/)
  const { secret, key } = fresh()
  const joined = await join({ code: code.toLowerCase(), name: "His PC", kind: "pc", key })
  assert.equal(joined.status, 201)
  assert.equal((await join({ code, name: "His PC", kind: "pc", key })).runner, joined.runner, "a lost answer can be asked for again")
  assert.equal((await join({ code, name: "Someone's", kind: "pc", key: fresh().key })).status, 410)
  assert.deepEqual((await objects("runner")).filter(({ id }) => id === joined.runner).map(({ name, online }) => [name, online]), [["His PC", false]])

  await assert.rejects(connect(joined.runner + "." + fresh().secret), /401/)
  const token = joined.runner + "." + secret
  let pc = await connect(token)
  // Anything that isn't a runner's is nobody's: no feed, no chat, no answer.
  for (const type of ["hello", "history.get", "feed.get", "request", "core.get"]) pc.say({ type, id: "x", text: "hi", capabilities: ["core.v1"], device: { kind: "mac", name: "x" }, query: { op: "open" } })
  pc.say(hello())
  pc.socket.send("ping")
  await pc.hears("pong", ({ type }) => type === "pong")
  assert.equal((await pc.hears("ready", ({ type }) => type === "runner.ready")).runner, joined.runner)

  const { made: thread } = await change({ op: "thread.create", text: "Fix the login", runner: joined.runner })
  const { command } = await pc.hears("the work", ({ type, command }) => type === "runner.command" && command.op === "start")
  pc.say({ type: "runner.accept", command: command.command })
  pc.say({ type: "runner.report", run: command.run, seq: 1, reports: [{ type: "state", state: "running" }] })
  await pc.hears("its first receipt", ({ type, seq }) => type === "runner.ack" && seq === 1)
  assert.deepEqual([...new Set(pc.heard.map(({ type }) => type))].filter((type) => type !== "pong" && !type.startsWith("runner.")), [])

  // The link breaks. The run is marked lost, and carries on when the computer is back.
  pc.socket.terminate()
  await until("lost", async () => (await objects("run")).find(({ id, lost }) => id === command.run && lost))
  pc = await connect(token)
  pc.say(hello([{ run: command.run, active: true }]))
  assert.deepEqual((await pc.hears("ready again", ({ type }) => type === "runner.ready")).acked, { [command.run]: 1 })
  for (let seq = 2; seq <= 40; seq++) pc.say({ type: "runner.report", run: command.run, seq, reports: [{ type: "message", text: "Line " + seq }] })
  pc.say({ type: "runner.report", run: command.run, seq: 41, reports: [{ type: "state", state: "done" }] })
  await until("done", async () => (await objects("run")).find(({ id, state }) => id === command.run && state === "done"))
  const said = (await ask({ type: "core.get", query: { op: "events", log: thread, limit: 200 } })).events.flatMap(({ body }) => (body.type === "message" && body.from === "agent" ? [body.text] : []))
  assert.deepEqual(said, Array.from({ length: 39 }, (_, i) => "Line " + (i + 2)), "in order, each once")

  // A second connection takes the place of the first.
  const second = await connect(token)
  second.say(hello())
  await second.hears("ready", ({ type }) => type === "runner.ready")
  await until("the first is closed", () => pc.closed === 4000)
  await sleep(300)
  assert.equal((await objects("runner")).find(({ id }) => id === joined.runner).online, true)

  await change({ op: "thread.create", text: "Something long", runner: joined.runner })
  const next = (await second.hears("more work", ({ type, command }) => type === "runner.command" && command.op === "start")).command
  assert.equal((await ask({ type: "runners.remove", runner: joined.runner })).type, "ok")
  await until("it is cut off", () => second.closed === 4001)
  await assert.rejects(connect(token), /401/)
  assert.ok(!(await objects("runner")).some(({ id }) => id === joined.runner))
  assert.deepEqual((await objects("run")).filter(({ id }) => id === next.run).map(({ state, reason }) => [state, reason]), [["failed", "His PC was removed."]])
})

test("nicknames belong to the existing device and runner, not to their reported names", async () => {
  const nickname = (target, device, nickname, was = null) => ask({ type: "device.nickname", target, device, nickname, was })
  const here = async () => (await ask({ type: "devices.list" })).devices.find((d) => d.this)
  const mac = await here()
  assert.ok(mac)
  assert.equal((await nickname("device", mac.id, "Work")).type, "ok")
  assert.equal((await nickname("device", mac.id, "Home")).type, "error")
  assert.equal((await nickname("device", mac.id, "Work".repeat(13), "Work")).type, "error")
  assert.equal((await here()).nickname, "Work")
  assert.equal((await nickname("device", mac.id, null, "Work")).type, "ok")
  assert.deepEqual(await here(), mac)

  const { code } = await ask({ type: "runners.invite" })
  const { secret, key } = fresh()
  const { runner } = await join({ code, name: "His PC", kind: "pc", key })
  const token = runner + "." + secret
  const row = async () => (await objects("runner")).find(({ id }) => id === runner)
  assert.equal((await nickname("runner", runner, "Home")).type, "ok")
  for (let i = 0; i < 2; i++) {
    const pc = await connect(token)
    pc.say(hello())
    assert.equal((await pc.hears("ready", ({ type }) => type === "runner.ready")).runner, runner)
    const current = await row()
    assert.deepEqual([current.name, current.nickname, current.online], ["His PC", "Home", true])
    pc.socket.terminate()
    await until("offline", async () => !(await row()).online)
  }
  assert.equal((await nickname("runner", runner, null, "Home")).type, "ok")
  assert.equal((await row()).nickname, undefined)
  assert.equal((await ask({ type: "runners.remove", runner })).type, "ok")
  assert.equal((await nickname("runner", runner, "Home")).type, "error")
  assert.equal(await row(), undefined)
})
