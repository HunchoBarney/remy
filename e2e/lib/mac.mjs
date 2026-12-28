import { isDeepStrictEqual } from "node:util"
import { createHash, generateKeyPairSync, createPrivateKey, createPublicKey, sign, randomUUID } from "node:crypto"
import { EventEmitter, once } from "node:events"
import { createServer } from "node:http"
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { extname, join } from "node:path"

const sha = (text) => createHash("sha256").update(text).digest("hex")
const b64 = (bytes) => Buffer.from(bytes).toString("base64url")
const uuidOf = (hex) => [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20, 32)].join("-")
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

const TO_BRAIN = new Set(["did.get",
  "core.get", "core.change", "core.watch", "core.fetch", "bots.get", "bots.change", "history.get", "history.delete", "memory.list", "memory.update", "memory.forget", "memory.learning",
  "apps.list", "apps.connect", "apps.remove", "apps.catalog", "feed.get", "feed.act", "feed.draft", "feed.send", "feed.review", "feed.review.cancel", "feed.submit", "feed.mutes", "feed.unmute", "quick.pin", "quick.remove",
  "place.set", "suggestions.get", "suggestion.act", "suggestions.settings", "suggestion.feedback", "catchup.get", "task.errand", "task.help", "feed.detail", "feed.find", "calendar.find", "event.rsvp", "event.open", "event.save", "event.delete",
  "run.review", "usage.get", "devices.link", "devices.list", "device.remove", "device.nickname", "runners.invite", "runners.remove", "billing.open", "hosted.settings", "weather.get", "activity.undo", "scan.status", "scan.retry",
  "phone.get", "phone.set", "phone.ring", "phone.call.shown", "phone.call.get", "phone.call.answer", "phone.call.stop", "phone.call.delete", "phone.call.reply", "phone.request.answer",
  "whoop.status", "whoop.connect", "whoop.disconnect", "whoop.day"])
/** A change to the shared core that sets an agent going, which a paused Mac refuses. */
const startsCoreWork = ({ type, command }) => type === "core.change" && ((command?.op === "thread.create" && command.text != null) || command?.op === "thread.send" || (command?.op === "request.answer" && command.yes !== false))
const LOADS = new Set(["history.get", "memory.list", "apps.list", "feed.get", "feed.mutes", "feed.detail", "feed.find", "calendar.find", "event.open", "suggestions.get", "calendar.get", "tasks.get", "usage.get", "devices.list", "weather.get", "phone.get"])
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".json": "application/json", ".woff2": "font/woff2", ".wasm": "application/wasm" }

const INJECTED = `(() => {
  window.remyAppOnly = true
  window.remyHomeKey = __HOME_KEY__
  const page = Math.random().toString(36).slice(2)
  const post = (channel, body) => fetch("/native/" + channel + "?page=" + page, { method: "POST", body: JSON.stringify(body) }).then((reply) => reply.json())
  let queue = Promise.resolve()
  const handlers = {
    remy: { postMessage(message) { const body = JSON.parse(JSON.stringify(message)); queue = queue.then(() => post("remy", body)).catch(() => {}) } },
    remyNotes: { postMessage: (message) => post("notes", message) },
  }
  const remyCode = { postMessage: (message) => post("code", message).then((reply) => { if (reply.refused) throw new Error(reply.refused); return reply }) }
  if (__CODE__) handlers.remyCode = remyCode
  window.webkit = { messageHandlers: handlers }
  const events = new EventSource("/native/events?page=" + page)
  const early = []
  const deliver = (message) => window.remy ? window.remy.receive(message) : early.push(message)
  events.addEventListener("remy", (event) => { while (window.remy && early.length) window.remy.receive(early.shift()); deliver(JSON.parse(event.data)) })
  events.addEventListener("code", (event) => window.dispatchEvent(new CustomEvent("remy:code", { detail: JSON.parse(event.data) })))
  events.addEventListener("code-update", (event) => window.dispatchEvent(new CustomEvent("remy:code-update", { detail: JSON.parse(event.data) })))
  events.addEventListener("code-terminal", (event) => window.dispatchEvent(new CustomEvent("remy:code-terminal", { detail: JSON.parse(event.data) })))
  events.addEventListener("code-ready", () => { handlers.remyCode = remyCode; window.dispatchEvent(new Event("remy:code-ready")) })
  events.addEventListener("code-gone", () => { delete handlers.remyCode })
  events.addEventListener("reload", () => location.reload())
})()`

export class Mac {
  constructor({ next = false, namesCard = true, dir, home, brain, keys, WebSocket, open = () => {}, code, panel = {}, talk = false, local = {}, version = { version: "0.2.0", build: "14" }, timeZone = "America/Los_Angeles", port = 0, log = () => {} }) {
    Object.assign(this, { next, namesCard, dir, home, brainURL: brain, keysCall: keys, WebSocket, onOpen: open, codeFactory: code, panel, offersTalk: talk, version, timeZone, port, log })
    mkdirSync(dir, { recursive: true })
    this.file = join(dir, "mac.json")
    this.saved = existsSync(this.file) ? JSON.parse(readFileSync(this.file, "utf8")) : { hidden: [], permissions: {}, receipts: {}, local: { calendars: [], events: [], lists: [], tasks: [], ...local } }
    if (!this.saved.key) this.saved.key = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "pem", type: "pkcs8" })
    this.save()
    this.pages = new Map()
    this.online = true
    this.reset()
    this.frames = []
    this.notices = []
    this.pageFrames = []
    this.pageReplies = new EventEmitter()
    /** What Live would have read out, with when each request went and its answer came. */
    this.said = []
  }

  get talks() { return this.offersTalk && this.features?.includes("app-only.voice.v1") === true }

  /** The talk button's state, as `HomeLink.show` sends it. */
  talk(state, partial = "") {
    const opens = !this.talking && state !== "standby"
    this.talking = state !== "standby"
    if (opens) Object.assign(this, { spoken: [], unnamed: new Set() })
    this.voice = { type: "voice", state, partial, said: this.spoken }
    this.send(this.voice)
    if (!opens || this.aimed) return
    this.aim = { type: "core.watch", id: "core-talk-" + randomUUID(), logs: [], talk: null, aim: randomUUID() }
    this.sendAim(this.aim)
  }

  sendAim(aim) {
    if (!this.features?.includes("core.v1")) return
    this.sending(aim)
    this.write(aim)
  }

  sending({ id, aim = id }) { this.aimSent = { aim, id, answered: this.aimSent?.aim === aim && this.aimSent.answered } }

  /** He says `text` to an open microphone, and Live hands it over as a request (`AppVoice.wired`). Returns what is read out. `final: false` sends words he is still saying, which the Mac app never does. */
  async speak(text, { wait = 30_000, final = true } = {}) {
    if (!this.talking) throw new Error("The microphone is closed")
    const words = text.split(" ")
    for (let n = 1; n <= words.length; n++) { this.talk("listening", words.slice(0, n).join(" ")); await sleep(30) }
    this.talk("thinking")
    const id = "voice-" + randomUUID()
    const turn = { id, text, at: Date.now() }
    this.said.push(turn)
    this.asked.set(id, { text, at: turn.at, aim: this.aim })
    this.unnamed.add(id)
    this.update(id, { title: text, state: "running", started_at: turn.at })
    this.sent.set(id, turn.at)
    this.submit(id, { type: "request", id, text, via: "voice", final })
    while (turn.answer === undefined && Date.now() - turn.at < wait) await sleep(10)
    return turn
  }

  /** Live answers small talk itself, and the Mac keeps it (`BrainLink.keepSpoken`). */
  chats(you, remy) { return this.talks && this.write({ type: "voice.turns", turns: [{ who: "you", text: you }, { who: "remy", text: remy }] }) }

  save() { writeFileSync(this.file, JSON.stringify(this.saved)) }

  reset() {
    Object.assign(this, { connected: false, features: undefined, place: undefined, runs: new Map(), activity: [], confirms: new Map(), typed: new Map(), asked: new Map(), sessionChat: [],
      sent: new Map(), receipts: new Map(), localOf: new Map(), missing: new Map(), reviewable: [], held: new Map(), aim: undefined, aimSent: undefined, epoch: randomUUID(), account: undefined, retryAt: undefined })
  }

  async token() {
    if (this.saved.token) return this.saved.token
    if (!this.online) throw new Error("offline")
    const made = await this.keysCall("/v1/installs", { method: "POST", body: {} })
    if (made.status !== 201) throw new Error("Remy's voice service didn't register this Mac.")
    this.saved.token = made.json.token
    this.save()
    return this.saved.token
  }

  async brainCall(path, { method = "GET", body, headers = {} } = {}) {
    if (!this.online) return
    try {
      const reply = await fetch(this.brainURL + path, { method, headers: { authorization: "Bearer " + await this.token(), ...(body ? { "content-type": "application/json" } : {}), ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) })
      return { status: reply.status, json: await reply.json().catch(() => ({})) }
    } catch {}
  }

  async proof(purpose) {
    const token = await this.token()
    const challenge = await this.brainCall("/v1/device/challenge", { method: "POST" })
    if (challenge?.status !== 200) return {}
    const key = createPrivateKey(this.saved.key)
    const jwk = createPublicKey(key).export({ format: "jwk" })
    const raw = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")])
    const text = ["remy-device-v1", purpose, challenge.json.nonce, sha(token)].join("\n")
    return { "X-Remy-Device-Key": b64(raw), "X-Remy-Device-Proof": challenge.json.nonce + "." + b64(sign("sha256", Buffer.from(text), { key, dsaEncoding: "ieee-p1363" })) }
  }

  async signIn(code) {
    const reply = await this.brainCall("/v1/account/redeem", { method: "POST", body: { code }, headers: await this.proof("redeem") })
    if (reply?.status !== 200) throw new Error("sign-in refused: " + JSON.stringify(reply))
    this.saved.signedIn = true
    this.save()
    return reply.json
  }

  get accountKey() { return this.saved.accountID ? sha("remy-home-" + this.saved.accountID).slice(0, 24) : "" }
  get notesSession() { return this.saved.accountID ? this.epoch + ":" + this.accountKey : undefined }
  get codeAccount() { return this.saved.accountID ? uuidOf(sha("remy-code-" + this.accountKey)) : undefined }

  async start() {
    this.stopping = undefined
    this.server = createServer((request, response) => this.serve(request, response).catch((error) => { this.log("shell " + error.stack); response.writeHead(500).end() }))
    await new Promise((done) => this.server.listen(this.port, "127.0.0.1", done))
    this.port = this.server.address().port
    this.url = "http://127.0.0.1:" + this.port + "/index.html"
    await this.lookUpAccount()
    await this.startCode()
    this.running = true
    this.loop = this.link()
    return this
  }

  startCode() {
    if (!this.codeFactory || !this.codeAccount) return
    return this.codeStarting ??= this.openCode(this.codeAccount)
  }

  async openCode(account) {
    this.code = await this.codeFactory({
      dir: join(this.dir, "code"), account, onSnapshot: (snapshot) => this.emit("code", snapshot),
      onUpdate: (update) => this.emit("code-update", update), onTerminal: (output) => this.emit("code-terminal", output),
      onBrain: (frame) => this.write(frame),
      pickFolder: () => (typeof this.panel.folder === "function" ? this.panel.folder() : this.panel.folder) ?? null,
      confirm: (detail) => { this.panel.asked?.push(detail); return typeof this.panel.allow === "function" ? this.panel.allow(detail) : this.panel.allow === true },
      log: (entry) => this.log("code " + JSON.stringify(entry).slice(0, 400)),
    })
    this.runner = this.code.brain
    if (this.codeSeen && this.codeSeen !== account) this.emit("reload", {})
    this.codeSeen = account
    this.emit("code-ready", {})
  }

  async stopCode() {
    await this.codeStarting
    const code = this.code
    this.code = this.codeStarting = this.runner = undefined
    this.emit("code-gone", {})
    if (code) this.codeClosed = await code.close()
  }

  stop() { return this.stopping ??= this.shutdown() }

  async shutdown() {
    this.running = false
    clearTimeout(this.reminding)
    const pages = [...this.pages.values()]
    this.pages.clear()
    this.socket?.terminate()
    this.wake?.()
    for (const page of pages) page.end()
    this.server?.closeAllConnections()
    await new Promise((done) => this.server ? this.server.close(done) : done())
    await this.stopCode()
    await this.loop
  }

  setOnline(online) {
    this.online = online
    if (!online) this.socket?.terminate()
    else this.wake?.()
  }

  async lookUpAccount() {
    const reply = await this.brainCall("/v1/account")
    if (reply?.status !== 200) return
    this.account = reply.json.account
    this.saved.accountID = this.account.id
    this.saved.homeKey ??= randomUUID()
    this.save()
  }

  emit(event, data) { for (const page of this.pages.values()) page.write("event: " + event + "\ndata: " + JSON.stringify(data) + "\n\n") }

  send(message) {
    this.pageFrames.push({ at: Date.now(), to: "page", message })
    this.emit("remy", message)
    if (message.id) this.pageReplies.emit("reply:" + message.id, message)
  }

  async serve(request, response) {
    const url = new URL(request.url, "http://mac")
    if (url.pathname === "/native/events") {
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" })
      response.write(":\n\n")
      const id = url.searchParams.get("page")
      this.pages.set(id, response)
      this.aimed = false
      request.on("close", () => { this.pages.delete(id); if (!this.pages.size) this.aimed = false })
      this.code?.documentChanged()
      if (this.code) response.write("event: code-ready\ndata: {}\n\n")
      return
    }
    if (url.pathname.startsWith("/native/")) {
      let body = ""
      for await (const chunk of request) body += chunk
      const message = JSON.parse(body)
      const channel = url.pathname.slice(8)
      let reply = {}
      if (channel === "remy") {
        for (let tries = 0; !this.pages.has(url.searchParams.get("page")) && tries < 100; tries++) await sleep(20)
        this.pageFrames.push({ at: Date.now(), to: "mac", message })
        this.receive(message)
      } else if (channel === "notes") reply = this.notes(message)
      else if (channel === "code") reply = this.code ? await this.code.perform(message).catch(() => ({ refused: "Unavailable" })) : { refused: "Unavailable" }
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(reply))
      return
    }
    const path = join(this.home, decodeURIComponent(url.pathname))
    if (!path.startsWith(this.home) || !existsSync(path) || !statSync(path).isFile()) return void response.writeHead(404).end()
    let bytes = readFileSync(path)
    if (url.pathname === "/index.html") {
      const script = INJECTED.replace("__HOME_KEY__", JSON.stringify(this.saved.homeKey ?? null)).replace("__CODE__", String(Boolean(this.code)))
      bytes = bytes.toString().replace("<head>", "<head><script>" + script + "</script>")
    }
    response.writeHead(200, { "content-type": TYPES[extname(path)] ?? "application/octet-stream", "cache-control": "no-store" }).end(bytes)
  }

  notes({ session, request }) {
    if (!this.notesSession || session !== this.notesSession) return { error: "unavailable" }
    const root = join(this.dir, "notes", this.accountKey)
    mkdirSync(root, { recursive: true })
    const read = (id) => JSON.parse(readFileSync(join(root, id + ".json"), "utf8"))
    if (request.op === "list") return { notes: readdirSync(root).map((name) => read(name.slice(0, -5))[0]).sort((a, b) => b.editedAt - a.editedAt) }
    if (request.op === "history") return { notes: existsSync(join(root, request.id + ".json")) ? read(request.id) : [] }
    if (request.op === "export") return { exported: true }
    const versions = existsSync(join(root, request.note.id + ".json")) ? read(request.note.id) : []
    if (request.note.version !== (versions[0]?.version ?? 0)) return { error: "conflict" }
    const now = Date.now()
    const note = { ...request.note, createdAt: versions[0]?.createdAt ?? now, editedAt: now, version: request.note.version + 1 }
    writeFileSync(join(root, note.id + ".json"), JSON.stringify([note, ...versions].slice(0, 20)))
    return { note }
  }

  settings() {
    const name = this.account?.name ?? "Sam Rivera"
    return {
      appOnly: true, hotkey: "", ...(this.talks ? { talk: true } : {}), wake: { on: false }, epoch: this.epoch, account_key: this.accountKey,
      apps: ["Calendar", "Reminders"].map((app) => ({ app, granted: this.saved.permissions[app] === true })),
      ...(this.saved.connectEmail ? { connect_email: true } : {}),
      ...(this.notesSession ? { notes_session: this.notesSession } : {}),
      ...(this.tv && { tv: this.tv }),
      login: "off", crash_reports: true, floating: false, menu_events: true, version: this.version,
      ...(this.account ? { account: { name, home: name.split(" ")[0] + "'s home", mac: "Sam’s MacBook Pro" } } : {}),
    }
  }

  hello() {
    this.send(this.connection())
    if (this.features) this.send({ type: "features", types: this.features })
    this.send({ type: "paused", paused: this.saved.paused === true })
    this.send({ type: "settings", settings: this.settings() })
    this.send(this.voice ?? { type: "voice", state: "standby" })
    this.send({ type: "activity", items: this.activity })
    if (this.place) this.send(this.place)
    for (const card of this.confirms.values()) if (card.expires_at > Date.now()) this.send(card)
    for (const { turns } of this.sessionChat) for (const turn of turns) this.send({ type: "turn", turn })
    for (const run of this.runs.values()) this.send({ ...run, type: "run" })
    this.agenda()
    this.lookUpAccount().then(() => { this.startCode()?.catch((error) => this.log("code " + error.message)); this.send({ type: "settings", settings: this.settings() }) })
  }

  connection() { return this.connected ? { type: "connection", state: "online" } : { type: "connection", state: "connecting", ...(this.retryAt ? { retry_at: this.retryAt } : {}) } }

  receive(message) {
    const { type, id = "" } = message
    const fail = (error) => this.send({ type: "error", id, error })
    const ok = (extra = {}) => this.send({ type: "ok", id, ...extra })
    if (type === "core.watch" && message.talk !== undefined) {
      this.aimed = true
      this.aim = message
      if (this.features) this.sending(message)
    }
    if (type === "confirm.answer") {
      const card = this.confirms.get(id)
      if (!this.saved.paused) this.confirms.delete(id)
      if (this.saved.paused || !this.connected || typeof message.yes !== "boolean" || !card || card.expires_at <= Date.now()) return this.send({ type: "confirm.cleared", id, outcome: "expired" })
      const request = "home-" + randomUUID()
      this.typed.set(request, "home")
      return this.forward({ type, id, yes: message.yes, request }) || fail("Remy can't reach its home right now.")
    }
    if (["voice.start", "voice.stop"].includes(type) && this.talks) {
      this.talk(type === "voice.start" ? "listening" : "standby")
      return ok()
    }
    if (["voice.start", "wake.settings", "eyes.settings", "eyes.calibrate"].includes(type)) return fail("That setting isn't available in this version of Remy.")
    if (type === "memory.remember") {
      if (message.session !== this.notesSession || !this.features?.includes(type)) return fail("Memory is unavailable.")
      return this.forward({ type, id, text: message.text }) || fail("Remy couldn't confirm the save. Check Memory before trying again.")
    }
    if (type === "history.delete" && message.conversation?.startsWith("mac-local-")) {
      const found = this.sessionChat.find((one) => one.conversation === message.conversation)
      this.sessionChat = this.sessionChat.filter((one) => one !== found)
      return this.send({ type: "history.deleted", id, turns: found?.turns.map((turn) => turn.id) ?? [] })
    }
    if (TO_BRAIN.has(type)) {
      if (this.saved.paused && (startsCoreWork(message) || (type === "bots.change" && message.command?.op !== "stop"))) return fail("Remy is paused.")
      if (["feed.act", "task.help"].includes(type)) this.typed.set(id, "home")
      return this.forward(message) || LOADS.has(type) || fail("Remy can't reach its home right now.")
    }
    if (this.next && type?.startsWith("mail.")) return this.forward(message) || fail("Remy can't reach its home right now.")
    if (this.planner(message, ok, fail)) return
    switch (type) {
      case "hello": return this.hello()
      case "request": {
        const text = message.text?.trim()
        if (!text) return
        if (this.saved.paused) return fail("Remy is paused. Resume Remy to ask again.")
        this.typed.set(id, "home")
        this.asked.set(id, { text, at: Date.now() })
        this.update(id, { title: text, state: "running", started_at: Date.now() })
        this.sent.set(id, Date.now())
        this.submit(id, { type: "request", id, text, via: "typed", ...(message.receipt ? { receipt: true } : {}), ...(this.namesCard ? { card: message.card ?? null } : {}) })
        if (!message.receipt) ok()
        return
      }
      case "stop":
        if (!message.run) for (const card of this.confirms.keys()) { this.send({ type: "confirm.cleared", id: card, outcome: "expired" }); this.confirms.delete(card) }
        this.stopRun(message.run)
        return ok()
      case "pause": this.pause(message.on ?? !this.saved.paused); return ok()
      case "open": this.onOpen(message.target); return ok()
      case "tv.settings":
        if (!this.tv) return fail("TV control is unavailable.")
        this.tv = { ...this.tv, on: message.on }
        this.send({ type: "settings", settings: this.settings() })
        return ok()
      case "permission.request":
        this.saved.permissions[message.app] = this.grant?.(message.app) ?? true
        this.save()
        this.send({ type: "settings", settings: this.settings() })
        this.sendCalendar(); this.sendTasks(); this.agenda()
        return ok()
      case "account.sign_out": return void this.signOut(id, fail, ok)
      case "travel.get": return this.send({ type: "travel", id, event: message.event, unavailable: "location" })
      case "contacts.mac": return this.send({ type: "contacts.mac", id, status: "denied" })
      case "contacts.photo": return this.send({ type, id })
      case "contacts.messages": return this.send({ type, id, messages: [] })
      case "apps.disconnect": return fail("Choose one account in Settings to remove.")
      case "update.check": return fail("This copy of Remy can't check for updates.")
      case "undo": return fail("Remy can't undo that yet.")
      default: return ok()
    }
  }

  /** Paused, the Mac closes its link to the Brain and keeps it closed, also after Remy is opened again. */
  pause(on) {
    if (on === (this.saved.paused === true)) return
    this.saved.paused = on
    this.save()
    this.send({ type: "paused", paused: on })
    if (!on) { this.backoff = 1; return void this.wake?.() }
    this.write({ type: "stop" })
    for (const id of [...this.sent.keys()]) this.settle(id, "Remy paused before this request finished.")
    this.dropped()
    const { socket } = this
    setTimeout(() => socket?.terminate(), 100)
    this.send(this.connection())
  }

  async signOut(id, fail, ok) {
    await this.stopCode()
    const reply = await this.brainCall("/v1/account/sign-out", { method: "POST", headers: await this.proof("sign_out") })
    if (reply?.status !== 200) { this.startCode(); return fail("Couldn't sign out. Check your connection and try again.") }
    ok()
    const { key, local } = this.saved
    this.saved = { key, local, hidden: [], permissions: this.saved.permissions, receipts: {} }
    this.save()
    this.reset()
    this.send({ type: "snapshot.clear" })
    this.signedOut?.()
  }

  planner(message, ok, fail) {
    const { type, id } = message
    const { local } = this.saved
    const isMac = (value) => String(value ?? "").startsWith("mac:")
    const done = (app, text) => { this.save(); ok(); const item = { id: "mac-" + randomUUID(), at: Date.now(), app, text, undoable: false, verified: true }; this.activity.push(item); this.send({ type: "activity", item }); this.sendCalendar(); this.sendTasks(); this.agenda() }
    switch (type) {
      case "calendar.get": this.range = [message.from, message.to]; this.forward(message); this.sendCalendar(id); return true
      case "tasks.get": this.forward(message); this.sendTasks(id); return true
      case "calendar.create":
        if (isMac(message.event?.calendar)) { local.events.push({ ...message.event, id: "mac:" + randomUUID() }); done("Calendar", "Added “" + message.event.title + "”"); return true }
        break
      case "calendar.update":
        if (isMac(message.event?.id)) { local.events = local.events.map((event) => event.id === message.event.id ? { ...event, ...message.event } : event); done("Calendar", "Changed “" + message.event.title + "”"); return true }
        break
      case "calendar.delete": {
        const target = message.event?.id ?? message.event
        if (isMac(target)) { local.events = local.events.filter((event) => event.id !== target); done("Calendar", "Deleted the event"); return true }
        break
      }
      case "calendar.show":
        if (isMac(message.calendar)) { this.saved.hidden = this.saved.hidden.filter((one) => one !== message.calendar).concat(message.shown ? [] : [message.calendar]); this.save(); this.sendCalendar(id); return true }
        break
      case "tasks.create":
        if (isMac(message.task?.list)) { local.tasks.push({ ...message.task, id: "mac:" + randomUUID() }); done("Reminders", "Added “" + message.task.title + "”"); return true }
        break
      case "tasks.update":
        if (isMac(message.task?.id)) { local.tasks = local.tasks.map((task) => task.id === message.task.id ? { ...task, ...message.task } : task); done("Reminders", "Changed the reminder"); return true }
        break
      case "tasks.complete":
        if (isMac(message.task)) { local.tasks = local.tasks.map((task) => task.id === message.task ? { ...task, done: message.done } : task); done("Reminders", "Completed the reminder"); return true }
        break
      default: return false
    }
    this.forward(message) || fail("Remy can't reach its home right now.")
    return true
  }

  sendCalendar(id) {
    if (!this.range) return
    const [from, to] = this.range
    const allowed = this.saved.permissions.Calendar === true
    const { calendars, events } = this.saved.local
    this.send({ type: "calendar", part: "mac", from, to, ...(id ? { id } : {}),
      calendars: allowed ? calendars.map((one) => ({ source: "mac", writable: true, ...one, shown: !this.saved.hidden.includes(one.id) })) : [],
      events: allowed ? events.filter((event) => event.end > from && event.start < to) : [] })
  }

  sendTasks(id) {
    const allowed = this.saved.permissions.Reminders === true
    this.send({ type: "tasks", part: "mac", ...(id ? { id } : {}), lists: allowed ? this.saved.local.lists.map((one) => ({ source: "mac", writable: true, ...one })) : [], tasks: allowed ? this.saved.local.tasks : [] })
  }

  agenda() {
    const start = new Date(new Date().toLocaleDateString("en-US")).getTime()
    const end = start + 2 * 86_400_000
    const { events, tasks } = this.saved.local
    const items = [
      ...(this.saved.permissions.Calendar ? events.filter((event) => !event.all_day && event.end > start && event.start < end).map((event) => ({ id: event.id, kind: "event", title: event.title, calendar: event.calendar, at: event.start, end: event.end, ...(event.link ? { link: event.link } : {}), ...(event.place ? { place: event.place } : {}) })) : []),
      ...(this.saved.permissions.Reminders ? tasks.filter((task) => !task.done && task.due && task.due < end).map((task) => ({ id: task.id, kind: "reminder", title: task.title, at: task.due })) : []),
    ].sort((a, b) => a.at - b.at)
    this.send({ type: "agenda", items })
  }

  update(id, patch) {
    const run = { id, title: this.asked.get(id)?.text ?? "Working", app: "", device: "Mac", state: "running", ...this.runs.get(id), ...patch }
    for (const key of Object.keys(run)) if (run[key] === null) delete run[key]
    this.runs.delete(id)
    this.runs.set(id, run)
    if (this.runs.size > 12) this.runs.delete(this.runs.keys().next().value)
    this.send({ ...run, type: "run" })
  }

  replied(id, text, state) {
    const wasTyped = this.typed.delete(id)
    const spoken = this.said.find((turn) => turn.id === id && turn.answer === undefined)
    if (spoken) {
      Object.assign(spoken, { answer: text, state, ms: Date.now() - spoken.at, aloud: this.talking === true })
      if (this.talking) this.talk("speaking")
    }
    const request = this.asked.get(id)
    this.asked.delete(id)
    if (this.runs.has(id)) this.update(id, { state: state === "error" ? "failed" : state === "confirm" ? "waiting" : "done", stuck: null })
    if (wasTyped && request?.noHistory) {
      const conversation = "mac-local-" + id
      const turns = [{ id, conversation, at: request.at, who: "you", text: request.text, via: "typed" }, { id: id + ".remy", conversation, at: Date.now(), who: "remy", text }]
      this.sessionChat.push({ conversation, turns })
      for (const turn of turns) this.send({ type: "turn", turn })
    }
  }

  async waitForPageReply(id, from, timeout = 5_000) {
    const recorded = this.pageFrames.slice(from).find(({ to, message }) => to === "page" && message.id === id)
    if (recorded) return recorded.message
    try {
      const [reply] = await once(this.pageReplies, "reply:" + id, { signal: AbortSignal.timeout(timeout) })
      return reply
    } catch (error) {
      if (error.name !== "AbortError") throw error
      throw new Error("No page reply for " + id, { cause: error })
    }
  }

  /** Sends one message as the page would and waits for the frame that answers it. */
  async ask(message, wait = 5_000) {
    const id = "rig-" + randomUUID()
    const from = this.pageFrames.length
    this.receive({ ...message, id })
    for (const started = Date.now(); Date.now() - started < wait; await sleep(20)) {
      const reply = this.pageFrames.slice(from).find((one) => one.to === "page" && one.message.id === id)
      if (reply) return reply.message
    }
    throw new Error("Nothing answered " + message.type)
  }

  forward(message) {
    const server = message.run && (this.receipts.get(message.run)?.run ?? this.reviewable.find((one) => one.id === message.run)?.run)
    return this.write(server ? { ...message, run: server } : message)
  }

  write(message) {
    this.frames.push({ at: Date.now(), to: "brain", message })
    if (this.socket?.readyState !== 1) return false
    this.socket.send(JSON.stringify(message))
    return true
  }

  settle(id, text, state = "error") {
    if (!this.sent.delete(id)) return
    this.held.delete(id)
    this.missing.delete(id)
    this.forget(id)
    if (this.asked.has(id)) this.asked.get(id).noHistory = true
    this.replied(id, text, state)
  }

  forget(id) {
    const receipt = this.receipts.get(id)
    if (!receipt) return
    this.receipts.delete(id)
    this.localOf.delete(receipt.request)
    if (receipt.run) { this.localOf.delete(receipt.run); this.reviewable.push({ id, run: receipt.run }) }
  }

  submit(id, message) {
    if (!this.connected || !this.features) {
      this.held.set(id, message)
      this.backoff = 1
      this.wake?.()
      setTimeout(() => this.held.has(id) && this.settle(id, "Remy couldn’t connect, so that request wasn’t sent. Try again in a moment."), 20_000).unref()
      return
    }
    const voice = message.via === "voice"
    if (!this.features.includes("request.receipts.v1")) { if (voice) this.spoke(id, id.toLowerCase()); return this.write(message) }
    const request = randomUUID()
    this.localOf.set(request, id)
    if (voice) this.spoke(id, request)
    if (voice && this.pipelines) {
      const frame = { ...message, id: request, reserve: true }
      this.receipts.set(id, { request, frame, pending: false, sent: true, pipelined: true })
      this.write(frame)
      return this.expect(id)
    }
    this.receipts.set(id, { request, frame: { ...message, id: request }, pending: true })
    this.write({ type: "request.reserve", request })
    this.expect(id)
  }

  get pipelines() { return this.features?.includes("request.receipts.pipeline.v1") === true }

  /** A spoken request is leaving, maybe again after a drop (`HomeLink.spoke`). */
  spoke(id, request) {
    const { aim } = this.asked.get(id) ?? {}
    const name = aim?.aim ?? aim?.id
    if (aim && name !== this.aimSent?.aim) this.sendAim(aim)
    if (!this.unnamed.delete(id) || !isDeepStrictEqual(aim?.talk, this.aim?.talk)) return
    if (name !== this.spokenAim) this.spoken = []
    this.spokenAim = name
    this.spoken.push(request)
    this.voice = { ...this.voice, said: this.spoken }
    this.send(this.voice)
  }

  expect(id) {
    setTimeout(() => {
      const receipt = this.receipts.get(id)
      if (!receipt || receipt.run || receipt.lost || !this.connected) return
      this.write({ type: "request.status", request: receipt.request })
      this.lose(id, false)
    }, 15_000).unref()
  }

  lose(id, dropped = true) {
    const receipt = this.receipts.get(id)
    Object.assign(receipt, { lost: true, dropped, pending: false })
    setTimeout(() => this.receipts.get(id) === receipt && receipt.lost && this.settle(id, this.uncertain(receipt)), 60_000).unref()
  }

  miss(id) {
    if (this.missing.has(id)) return
    const missed = { stopping: false }
    this.missing.set(id, missed)
    setTimeout(() => this.missing.get(id) === missed && this.giveUp(id, missed), 60_000).unref()
  }

  giveUp(id, missed) {
    this.settle(id, missed.stopping ? "Remy stopped anything more from happening, but a step may already have gone out. Check what happened."
      : "Remy lost its connection before it could confirm the result. Check what happened before trying again.")
  }

  uncertain(receipt) {
    if (!receipt.sent) return receipt.dropped ? "Remy couldn’t connect, so that request wasn’t sent. Try again in a moment." : "Remy couldn’t take that request just now, so it wasn’t sent. Try again in a moment."
    return receipt.dropped ? "Remy lost its connection before it could confirm the result. Check what happened before trying again." : "Remy couldn’t confirm whether that request ran. Check what happened before trying again."
  }

  stopRun(run) {
    for (const id of run ? [run] : [...new Set([...this.sent.keys(), ...this.receipts.keys()])]) {
      if (this.held.delete(id)) { this.settle(id, "Okay, I stopped.", "done"); if (run) return; continue }
      const receipt = this.receipts.get(id)
      if (!receipt) { if (this.missing.has(id)) this.missing.get(id).stopping = true; continue }
      receipt.stopping = true
      if (this.connected) this.write({ type: "request.stop", request: receipt.request })
      else if (!receipt.lost) this.lose(id)
      if (run) return
    }
    this.write({ type: "stop", ...(run ? { run } : {}) })
  }

  receipt(message) {
    const [id, receipt] = [...this.receipts].find(([, one]) => one.request === message.request) ?? []
    if (!receipt) return
    switch (message.state) {
      case "reserved":
        if (receipt.sent || receipt.stopping) return
        Object.assign(receipt, { pending: false, lost: false, sent: true })
        this.write(receipt.frame)
        return this.expect(id)
      case "accepted":
        if (!receipt.stopping) receipt.lost = false
        if (receipt.run) return
        if (!receipt.stopping && receipt.frame?.receipt) this.fromBrain({ type: "ok", id })
        receipt.run = message.run
        this.localOf.set(message.run, id)
        return
      case "unsent":
        if (!receipt.lost || receipt.stopping || receipt.run) return
        Object.assign(receipt, { lost: false, pending: true, sent: false })
        this.write({ type: "request.reserve", request: receipt.request })
        return this.expect(id)
      case "completed": {
        if (!receipt.lost && !receipt.stopping && receipt.run) return
        if (message.run) this.write({ type: "request.result_ack", request: receipt.request, run: message.run })
        const says = message.outcome === "done" ? ["Remy finished that, but its reply was lost when the connection dropped.", "done"]
          : message.outcome === "stopped" ? receipt.stopping ? ["Okay, I stopped.", "done"] : ["Remy lost its connection before it did anything, so nothing changed. Ask again when you’re ready."]
          : ["Remy couldn’t finish that, and the connection dropped before it could say why."]
        return this.sent.has(id) ? this.settle(id, ...says) : this.forget(id)
      }
      case "unknown":
        if (!receipt.lost && !receipt.stopping && receipt.run) return
        return this.settle(id, receipt.stopping ? receipt.sent ? "Remy stopped anything more from happening, but a step may already have gone out. Check what happened." : "Okay, I stopped." : this.uncertain(receipt))
    }
  }

  async link() {
    this.backoff = 1
    while (this.running) {
      if (this.online && !this.saved.paused) await this.connect().catch((error) => this.log("link " + error.message))
      if (!this.running) return
      this.dropped()
      this.retryAt = Date.now() + this.backoff * 1000
      this.send(this.connection())
      await new Promise((done) => { this.wake = done; setTimeout(done, this.backoff * 1000) })
      this.backoff = Math.min(this.backoff * 2, 30)
    }
  }

  dropped() {
    const was = this.connected
    this.runner?.gone?.()
    this.connected = false
    this.features = undefined
    if (this.aimSent?.answered === false) this.aimSent = undefined
    for (const [id, receipt] of this.receipts) {
      if (receipt.lost) continue
      if (this.sent.has(id) || (receipt.run && receipt.stopping)) this.lose(id)
      else if (!receipt.run) this.forget(id)
    }
    for (const id of [...this.sent.keys()]) if (!this.receipts.has(id) && !this.held.has(id)) this.miss(id)
    if (was) for (const id of this.confirms.keys()) this.send({ type: "confirm.cleared", id, outcome: "expired" })
    this.confirms.clear()
  }

  async connect() {
    const headers = { Authorization: "Bearer " + await this.token(), ...await this.proof("node").catch(() => ({})) }
    const socket = new this.WebSocket(this.brainURL.replace("http", "ws") + "/v1/node", { headers })
    this.socket = socket
    let refused
    socket.on("unexpected-response", (_, reply) => { refused = reply.statusCode; socket.terminate() })
    socket.on("open", () => this.write({
      type: "hello", device: "mac", appOnly: true, runs: true, time_zone: this.timeZone, remote_requester: false, screen: false, tools: [], phone: false, tv: false, tv_paired: false, onboarded: true,
      capabilities: ["bots.v1", "request.receipts.v1", "mail.actions.v1", "consent.tiers.v1", "scan.progress", "reply.partial.v1", "core.v1", "core.alerts.v1", "core.reminders.v1", ...(this.runner ? ["runner.v1"] : []), ...(this.offersTalk ? ["app-only.voice.v1", "request.receipts.pipeline.v1"] : [])],
    }))
    socket.on("message", (data) => {
      const message = JSON.parse(data)
      this.frames.push({ at: Date.now(), to: "mac", message })
      try { this.handle(message) } catch (error) { this.log("shell " + error.stack) }
    })
    await new Promise((done) => { socket.on("close", done); socket.on("error", done) })
    this.refused = refused
  }

  handle(message) {
    if (message.type !== "request.receipt") for (const key of ["id", "run"]) {
      const id = this.localOf.get(message[key]) ?? (key === "run" && this.reviewable.find((one) => one.run === message.run)?.id)
      if (id) message[key] = id
    }
    switch (message.type) {
      case "ready": this.backoff = 1; this.connected = true; this.retryAt = undefined; this.send(this.connection()); return
      case "call": return this.write({ type: "result", id: message.id, ok: false, error: "Mac control isn't available in this version of Remy." })
      case "status": {
        if (!this.runs.has(message.id) && !message.changes) return
        const patch = { stuck: message.stuck ?? null }
        for (const key of ["started_at", "stage", "changes", "label", "slot"]) if (message[key] !== undefined) patch[key] = message[key]
        if (message.step) patch.step = message.step
        if (!this.runs.has(message.id)) patch.state = "done"
        return this.update(message.id, patch)
      }
      case "reply": {
        if (message.id.startsWith("rr_")) return
        const receipt = this.receipts.get(message.id)
        if (message.state !== "confirm" && receipt) {
          if (receipt.run) this.write({ type: "request.result_ack", request: receipt.request, run: receipt.run })
          this.forget(message.id)
        }
        this.sent.delete(message.id)
        this.missing.delete(message.id)
        if (message.history === false && this.asked.has(message.id)) this.asked.get(message.id).noHistory = true
        return this.replied(message.id, message.text ?? "", message.state ?? "done")
      }
      case "ended": this.sent.delete(message.id); this.missing.delete(message.id); this.forget(message.id); if (this.runs.has(message.id)) this.update(message.id, { state: "stopped", step: "Replaced", stuck: null }); return
      case "run.stopped": return
      case "request.receipt": return this.receipt(message)
      case "request.resumed": {
        const missed = this.missing.get(message.id)
        if (missed && message.state !== "running") this.giveUp(message.id, missed)
        else if (missed && !missed.stopping) this.missing.delete(message.id)
        return
      }
      case "features":
        this.features = message.types
        this.runner?.features?.(message.types)
        this.fromBrain(message)
        this.send({ type: "settings", settings: this.settings() })
        for (const [id, receipt] of this.receipts) {
          if (!receipt.lost) continue
          if (receipt.stopping) { this.write({ type: "request.stop", request: receipt.request }); continue }
          if (!this.pipelines || !receipt.pipelined || receipt.run) { this.write({ type: "request.status", request: receipt.request }); continue }
          receipt.lost = false
          this.spoke(id, receipt.request)
          this.write(receipt.frame)
          this.expect(id)
        }
        for (const [id, missed] of [...this.missing]) {
          if (!message.types.includes("request.resume.v1")) { this.giveUp(id, missed); continue }
          if (missed.stopping) this.write({ type: "stop", run: id })
          this.write({ type: "request.resume", id })
        }
        for (const [id, held] of [...this.held]) { this.held.delete(id); this.submit(id, held) }
        if (message.types.includes("scan.connect")) this.write({ type: "scan.status", id: "scan-" + randomUUID() })
        return
      default: return message.type.startsWith("runner.") ? this.runner?.hear(message) : this.fromBrain(message)
    }
  }

  /** What macOS shows him of the reminders the brain last sent: each once, at its time, also offline and after a restart, until it leaves the list (ReminderAlerts.swift). */
  remind(reminders = this.reminders) {
    this.reminders = reminders
    clearTimeout(this.reminding)
    const told = this.saved.told ??= []
    for (const one of reminders) if (one.at <= Date.now() && !told.includes(one.id)) { told.push(one.id); this.notices.push(one); this.save() }
    const next = Math.min(...reminders.filter(({ at }) => at > Date.now()).map(({ at }) => at))
    if (next < Infinity) this.reminding = setTimeout(() => this.remind(), Math.min(next - Date.now() + 5, 86_400_000)).unref()
  }

  fromBrain(message) {
    if (message.type === "core.alerts" && message.reminders) this.remind(message.reminders)
    if (message.id && message.id === this.aimSent?.id) this.aimSent.answered = true
    switch (message.type) {
      case "place": this.place = message; break
      case "calendar": case "tasks": message.part = "brain"; break
      case "activity": if (message.item) this.activity = [...this.activity.filter((one) => one.id !== message.item.id), message.item].slice(-200); break
      case "confirm":
        if (message.remote || !(message.expires_at > Date.now())) return
        this.confirms.set(message.id, message)
        break
      case "confirm.cleared":
        this.confirms.delete(message.id)
        for (const [id, run] of this.runs) if (run.state === "waiting") this.update(id, { state: message.outcome === "yes" ? "done" : "stopped" })
        break
    }
    this.send(message)
  }
}
