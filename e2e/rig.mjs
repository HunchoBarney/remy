import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs"
import { createServer } from "node:http"
import { createServer as createSocket } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { startGitHub } from "./code/github.mjs"
import { setClock } from "./lib/clock.mjs"
import { cache, from, install, repo, startCloud, wranglerRequire } from "./lib/cloud.mjs"
import { ME, macPlanner } from "./lib/life.mjs"
import { Mac } from "./lib/mac.mjs"
import { makeModel } from "./lib/model.mjs"
import { makeLive, makeTwilio } from "./lib/phone.mjs"
import { makeServices } from "./lib/services.mjs"
import { makeWhoop } from "./lib/whoop.mjs"

const freePort = () => new Promise((done) => { const server = createSocket().listen(0, "127.0.0.1", () => { const { port } = server.address(); server.close(() => done(port)) }) })

export function buildHome() {
  install()
  const root = join(from.home, "nodes/mac/Home")
  const out = join(cache, "home")
  const done = spawnSync(process.execPath, ["node_modules/vite/bin/vite.js", "build", "--outDir", out, "--emptyOutDir", "--logLevel", "error"], { cwd: root, encoding: "utf8" })
  if (done.status !== 0) throw new Error("Home didn't build\n" + done.stdout + done.stderr)
  return out
}

async function startPhone(brain, options, log) {
  const require = wranglerRequire()
  const { WebSocketServer, WebSocket } = require("ws")
  const { fetch } = require("miniflare")
  const live = makeLive({ WebSocketServer })
  await live.ready
  const twilio = makeTwilio({ brain: () => brain, WebSocket, log, ...options })
  return {
    live, twilio, brainVars: { PHONE: "on", TWILIO_ACCOUNT_SID: twilio.account.sid, TWILIO_AUTH_TOKEN: twilio.account.token, TWILIO_NUMBER: twilio.account.number, PHONE_SECRET: "rig-phone-secret-".repeat(3) },
    liveSocket: () => fetch(live.url() + "/v1/live/sessions", { headers: { upgrade: "websocket" } }),
  }
}

/** The real Mac Code stack and a project for the folder panel. Built only for someone who asks for Code. */
async function prepareCode({ folder, harness, ...options }, dir) {
  const done = spawnSync(process.execPath, [join(repo, "e2e/code/setup.mjs")], { stdio: ["ignore", "ignore", "inherit"] })
  if (done.status !== 0) throw new Error("The Code engine isn't set up. Run node e2e/code/setup.mjs to see why.")
  const { makeRepo, startCode } = await import("./code/index.mjs")
  const project = join(dir, "projects/notes-api")
  if (folder === undefined && !existsSync(project)) makeRepo(project)
  const github = harness ? await startGitHub() : undefined
  if (folder === undefined) github?.publish({ path: project, origin: project + ".origin.git" })
  return { github, folder: folder === undefined ? project : folder, start: (settings) => startCode({ ...options, harness, githubToken: github?.token, ...settings }) }
}

/** What is finished in the Brain but still switched off in brain/wrangler.toml. Nothing here spends or schedules by itself. */
const NEXT = { CORE: "on", MAIL_VIEW: "on", MAIL_JUDGE: "on" }

/** Remy, whole: the real Brain and jarvis-keys, the real Home page, a stand-in for the Mac around it, and invented accounts. */
export async function startRig({ dir = mkdtempSync(join(tmpdir(), "remy-rig-")), connected = [], signIn = true, home, port = 0, next = process.env.REMY_RIG_NEXT === "on", core = next || process.env.REMY_RIG_CORE === "on", log = () => {}, code, mailbox, talk = false, model: modelOptions, phone: phoneOptions, whoop: whoopOn = false, brainVars, keysVars, owner = Boolean(phoneOptions) || whoopOn } = {}) {
  // Remy calls stores only while they're open, and last night is over by late morning, so with either every part starts at the same hour of the same day.
  if (phoneOptions || whoopOn) setClock()
  install()
  mkdirSync(dir, { recursive: true })
  const pages = home ?? (existsSync(join(cache, "home/index.html")) && process.env.REMY_RIG_NO_BUILD ? join(cache, "home") : buildHome())
  const model = makeModel({ file: join(dir, "model.jsonl"), ...modelOptions })
  const cloudPort = await freePort()
  const cloudURL = "http://127.0.0.1:" + cloudPort
  const phone = phoneOptions && await startPhone(cloudURL, phoneOptions === true ? {} : phoneOptions, log)
  const whoop = whoopOn ? makeWhoop(cloudURL) : undefined
  const services = await makeServices({ model, phone, whoop, mailbox, file: join(dir, "services.json"), log: (line) => log("net " + line) })
  const cloud = await startCloud({ dir: join(dir, "cloud"), port: cloudPort, outbound: services.outbound, log: (line) => log("worker " + line), brainVars: { BRAIN_URL: cloudURL, ...(core ? { CORE: "on" } : {}), ...(next ? NEXT : {}), ...phone?.brainVars, ...whoop?.brainVars, ...brainVars }, keysVars: { ...(phone ? { PHONE_LIVE: "on", LIVE_PER_MINUTE: "60" } : {}), ...keysVars }, phone: Boolean(phone) })
  const web = createServer(services.browser)
  await new Promise((done) => web.listen(0, "127.0.0.1", done))
  const webURL = "http://127.0.0.1:" + web.address().port
  const opened = []
  const listeners = new Set()
  const quitting = new Set()
  const open = (target) => {
    const url = String(target).replace("https://connect.composio.dev", webURL)
    opened.push(url)
    log("opened " + url)
    for (const listener of listeners) listener(url)
  }
  const { WebSocketServer, WebSocket } = cloud.require("ws")
  const coding = code && await prepareCode(code === true ? {} : code, dir)
  const panel = { folder: coding?.folder, allow: true, asked: [] }
  // An app from before 0.2.1 doesn't say which card a typed yes is for.
  const namesCard = readFileSync(join(from.home, "nodes/mac/Sources/Remy/BrainLink.swift"), "utf8").includes('frame["card"]')
  const makeMac = (name = "mac", options = {}) => new Mac({ next, namesCard, dir: join(dir, name), home: pages, brain: cloudURL, keys: cloud.keys, WebSocket, open, panel, code: coding && ((settings) => coding.start({ ...settings, onOpen: open })), local: macPlanner(), talk, log, ...options })
  const invite = async (name = ME.name) => {
    if (owner) return { code: (await cloud.admin("/admin/owner-code", { method: "POST" })).json.code, account: { id: "owner" } }
    const made = await cloud.admin("/admin/invites", { method: "POST", body: { name } })
    if (made.status !== 201) throw new Error("no invite: " + made.text)
    return made.json
  }
  let mac = makeMac("mac", { port })
  const rig = {
    dir, cloud, services, model, opened, panel, invite, phone, whoop: whoop?.server, github: coding?.github, makeMac, get mac() { return mac }, get url() { return mac.url },
    onOpen: (listener) => { listeners.add(listener); return () => listeners.delete(listener) },
    fault: (match, options) => { const one = { match, ...options }; services.faults.push(one); return () => services.faults.splice(services.faults.indexOf(one), 1) },
    /** Called before the Mac app quits, which takes its window with it. */
    onQuit: (listener) => { quitting.add(listener) },
    async restart() { await Promise.all([...quitting].map((listener) => listener())); await mac.stop(); mac = await makeMac("mac", { port: mac.port }).start(); return mac },
    async stop() { await mac.stop(); coding?.github?.close(); web.closeAllConnections(); web.close(); await cloud.stop(); services.save(); phone?.live.stop() },
  }
  if (signIn && !mac.saved.signedIn) {
    const { code: ticket, account } = await invite()
    await mac.signIn(ticket)
    rig.account = account.id
  } else rig.account = mac.saved.accountID
  for (const app of connected) if (!services.active(rig.account, app)) services.connect(rig.account, app)
  await mac.start()
  return rig
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2)
  const value = (name) => { const at = args.indexOf("--" + name); return at < 0 ? undefined : args[at + 1] }
  const code = args.includes("--code") && { signedIn: args.includes("--code-signed-in"), editing: args.includes("--code-editing"), harness: args.includes("--code-harness"), folder: value("folder") }
  const rig = await startRig({ code, dir: value("dir"), port: Number(value("port") ?? 4870), connected: value("connected")?.split(",") ?? [], core: args.includes("--core"), next: args.includes("--next"), log: args.includes("--quiet") ? undefined : console.log })
  if (code) rig.onOpen((url) => url.startsWith("https://auth.openai.com/") && void rig.mac.code.signIn())
  console.log("\nRemy is running: " + rig.url + "\nState: " + rig.dir + (code ? "\nCode's folder panel returns " + rig.panel.folder : "") + "\nPress Control-C to stop.")
  process.on("SIGINT", async () => { await rig.stop(); process.exit() })
}
