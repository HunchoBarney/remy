/**
 * Runs an iPhone, a TV, a PC and a Mac as their shipped apps speak, against one Brain, and records the shape of all they hear.
 *   REMY_RIG_BRAIN=<checkout> node e2e/release/devices.mjs <out.json>
 * Run it for two Brains and compare the files with --diff <a.json> <b.json>.
 */
import { spawnSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { repo } from "../lib/cloud.mjs"

const [first, second, third] = process.argv.slice(2)
if (first === "--diff") {
  const [a, b] = [second, third].map((file) => JSON.parse(readFileSync(file, "utf8")))
  let gone = 0
  for (const who of Object.keys(a)) for (const type of new Set([...Object.keys(a[who]), ...Object.keys(b[who] ?? {})])) {
    const was = a[who][type] ?? [], now = b[who]?.[type] ?? []
    const lost = was.filter((path) => !now.includes(path)), added = now.filter((path) => !was.includes(path))
    if (lost.length) { gone++; console.log("- " + who + " " + type + " no longer has " + lost.join(", ")) }
    if (added.length) console.log("+ " + who + " " + type + " now has " + added.join(", "))
  }
  process.exit(gone ? 1 : 0)
}

const { startRig } = await import("../rig.mjs")
const wait = (ms) => new Promise((done) => setTimeout(done, ms))
const rig = await startRig({ owner: true, connected: ["gmail", "googlecalendar", "slack"] })
rig.model.thinks = 100
for (let tries = 0; !rig.mac.features && tries < 200; tries++) await wait(50)
const { WebSocket } = rig.cloud.require("ws")

const READ = `import ast, json, sys
known = {}
for node in ast.parse(sys.stdin.read()).body:
    if isinstance(node, (ast.Assign, ast.AnnAssign)):
        name = getattr(node.targets[0] if isinstance(node, ast.Assign) else node.target, "id", "")
        if name in ("COMPUTER_ACTIONS", "TOOLS"): known[name] = eval(ast.unparse(node.value), known)
print(json.dumps(known["TOOLS"]))`
/** The tools a PC offers, from its own source. */
const pcTools = () => {
  const done = spawnSync("python3", ["-I", "-c", READ], { input: readFileSync(join(repo, "nodes/windows/remy_windows/tools.py"), "utf8"), encoding: "utf8" })
  if (done.status !== 0) throw new Error(done.stderr)
  return JSON.parse(done.stdout)
}

const kinds = {
  iphone: { device: { kind: "ios", name: "iPhone" }, hello: { type: "hello", device: { kind: "ios", name: "iPhone", remote: true }, tools: [], time_zone: "America/Los_Angeles", runs: false, capabilities: ["request.receipts.v1"] } },
  tv: { device: { kind: "tv", name: "Remy TV" }, hello: { type: "hello", device: { kind: "tv", name: "Remy TV" }, tools: [], screens: { view: true } } },
  pc: { device: { kind: "windows", name: "PC" }, hello: { type: "hello", device: { kind: "windows", name: "PC", remote: true }, tools: pcTools(), time_zone: "America/Los_Angeles", runs: true } },
}
const heard = {}, trouble = []

for (const [who, { device, hello }] of Object.entries(kinds)) {
  const mac = rig.makeMac(who)
  const { code } = await rig.invite()
  const redeem = async () => mac.brainCall("/v1/account/redeem", { method: "POST", body: { code, device }, headers: await mac.proof("redeem") })
  let reply = await redeem()
  for (let tries = 0; reply?.status === 202 && tries < 10; tries++) {
    const join = rig.mac.frames.filter(({ message }) => message.type === "devices.join").at(-1)?.message
    if (join) rig.mac.receive({ type: "devices.join.answer", id: "join-" + who, join: join.join, fingerprint: join.device.fingerprint, allow: true })
    await wait(500)
    reply = await redeem()
  }
  if (reply?.status !== 200) { trouble.push(who + " couldn't sign in: " + JSON.stringify(reply)); continue }
  const frames = heard[who] = []
  const socket = new WebSocket(rig.cloud.url.replace("http", "ws") + "/v1/node", { headers: { Authorization: "Bearer " + await mac.token(), ...await mac.proof("node") } })
  let closed
  socket.on("message", (data) => {
    const message = JSON.parse(data)
    frames.push(message)
    if (message.type === "call") socket.send(JSON.stringify({ type: "result", id: message.id, ok: true, result: "Done" }))
  })
  socket.on("close", (at) => { closed = at })
  socket.on("error", (error) => trouble.push(who + ": " + error.message))
  if (!await new Promise((done) => { socket.on("open", () => done(true)); socket.on("close", () => done(false)) })) continue
  const say = async (message) => { socket.send(JSON.stringify(message)); await wait(700) }
  const until = async (test, what) => { for (let tries = 0; tries < 300; tries++) { if (frames.some(test)) return; await wait(50) } trouble.push(who + " never got " + what) }
  await say(hello)
  await until((one) => one.type === "ready", "ready")
  if (who === "iphone") {
    await say({ type: "push.register", token: "a".repeat(64), env: "production" })
    for (const message of [{ type: "feed.get" }, { type: "history.get", limit: 6 }, { type: "calendar.get", from: Date.now(), to: Date.now() + 2 * 86_400_000 }, { type: "tasks.get" }, { type: "devices.list" }])
      await say({ ...message, id: who + "-" + message.type })
    await until((one) => one.type === "feed" && one.items?.length, "a feed")
    const id = crypto.randomUUID()
    const item = frames.filter((one) => one.type === "feed" && one.items?.length).at(-1)?.items.find((one) => one.app === "gmail")
    if (item) { await say({ type: "feed.draft", id: who + "-draft", items: [item.id] }); await say({ type: "feed.act", id: who + "-act", item: item.id, action: "done" }) }
    if (frames.some((one) => one.type === "features" && one.types.includes("request.receipts.v1"))) {
      socket.send(JSON.stringify({ type: "request.reserve", request: id }))
      await until((one) => one.request === id, "a receipt")
    }
    const plain = "iphone-plain"
    await say({ type: "request", id: plain, text: "What's on my calendar tomorrow?", via: "typed" })
    await until((one) => one.id === plain && one.type === "reply" && one.state !== "running", "an answer")
    await say({ type: "request", id: "iphone-send", text: "Reply to Jordan saying See you there", via: "typed" })
    await until((one) => one.id === "iphone-send" && one.type === "reply" && one.state !== "running", "an answer to a send")
    frames.push({ type: "asked to send", said: frames.filter((one) => one.id === "iphone-send" && one.type === "reply").at(-1)?.text })
  }
  if (who === "pc") {
    await say({ type: "request", id: "pc-plain", text: "What's on my calendar tomorrow?", via: "typed" })
    await until((one) => one.id === "pc-plain" && one.type === "reply", "an answer")
    await say({ type: "devices.link", id: "pc-link" })
  }
  await wait(1500)
  if (closed !== undefined) trouble.push(who + " was closed with " + closed)
  socket.close()
}
heard.mac = rig.mac.frames.filter((one) => one.to === "mac").map((one) => one.message)
await rig.stop()

const shapes = (value, path = "") => Array.isArray(value) ? value.flatMap((one) => shapes(one, path + "[]")) : value && typeof value === "object" ? Object.entries(value).flatMap(([key, one]) => shapes(one, path + "." + key)) : [path + ":" + (value === null ? "null" : typeof value)]
const out = {}
for (const [who, frames] of Object.entries(heard)) for (const frame of frames) {
  const seen = (out[who] ??= {})[frame.type] ??= []
  for (const path of [...shapes(frame), ...(frame.type === "error" ? ["=" + frame.error] : []), ...(frame.said ? ["=" + frame.said] : []), ...(frame.type === "features" ? frame.types.map((one) => "=" + one) : [])]) if (!seen.includes(path)) seen.push(path)
}
writeFileSync(first, JSON.stringify(out, null, 1))
for (const [who, types] of Object.entries(out)) console.log(who + ": " + Object.keys(types).join(" "))
console.log(trouble.length ? "✖ " + trouble.join("\n✖ ") : "✔ every device signed in, stayed connected and was answered")
process.exit(trouble.length ? 1 : 0)
