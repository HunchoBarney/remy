import { createHmac, randomBytes } from "node:crypto"

const FRAME_MS = 20, BYTES = 160
const LOUD = Buffer.from(Array.from({ length: BYTES }, (_, i) => (Math.sin(i / 3) > 0 ? 0x90 : 0x10))).toString("base64")
const QUIET = Buffer.alloc(BYTES, 0xff).toString("base64")
const hex = (bytes) => randomBytes(bytes).toString("hex")
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))
const attributes = (text) => Object.fromEntries([...text.matchAll(/(\w+)="([^"]*)"/g)].map(([, name, value]) => [name, plain(value)]))
const plain = (text) => text.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&amp;", "&")

/** The TwiML verbs Remy uses, in order, as Twilio would follow them. */
function verbs(xml) {
  const body = /<Response>([\s\S]*)<\/Response>/.exec(xml)?.[1] ?? ""
  return [...body.matchAll(/<(Gather|Connect|Say|Redirect)\b([^>]*)>([\s\S]*?)<\/\1>|<(Pause|Hangup|Reject)\b([^>]*)\/>/g)]
    .map(([, name, attrs, inner, single, more]) => ({ name: name ?? single, ...attributes(attrs ?? more ?? ""), inner: inner ?? "" }))
}

/**
 * A stand-in for Twilio, for the parts Remy uses: signed webhooks and TwiML, Media Streams in both directions, the call
 * and lookup APIs. Audio moves at the speed of a real call, so talking over Remy and dead air behave as they would.
 */
export function makeTwilio({ brain, WebSocket, number = "+14157362100", speech = 0.02, log = () => {} }) {
  const account = { sid: "AC" + hex(16), token: hex(16), number }
  const calls = new Map(), requests = [], faults = []
  const lines = new Map()
  let types = () => "landline", answer = () => "pickup"
  const sign = (url, params, token = account.token) => createHmac("sha1", token).update(url + Object.keys(params ?? {}).sort().map((name) => name + params[name]).join("")).digest("base64")
  const post = async (url, params, { token, signature } = {}) => {
    const reply = await fetch(url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": signature ?? sign(url, params, token) }, body: new URLSearchParams(params).toString() })
    return { status: reply.status, text: await reply.text() }
  }

  class Call {
    constructor(fields) {
      Object.assign(this, { sid: "CA" + hex(16), status: "ringing", heard: [], cleared: [], pressed: [], events: [], streams: 0, startedAt: Date.now(), ...fields })
      calls.set(this.sid, this)
      this.over = new Promise((done) => { this.finished = done })
      this.joined = []
    }
    params(more = {}) { return { AccountSid: account.sid, CallSid: this.sid, From: this.from, To: this.to, Direction: this.direction, CallStatus: this.status, ApiVersion: "2010-04-01", ...more } }
    /** What the person hears Twilio itself say. */
    get said() { return this.heard.filter((one) => one.by === "twilio").map((one) => one.text).join(" ") }

    async follow(xml) {
      for (const verb of verbs(xml)) {
        if (this.ended) return
        this.events.push({ at: Date.now(), verb: verb.name })
        if (verb.name === "Reject") return this.end("busy")
        if (verb.name === "Hangup") return this.end()
        if (verb.name === "Pause") await sleep(Number(verb.length ?? 1) * 1000 * speech)
        if (verb.name === "Say") await this.hears(plain(verb.inner))
        if (verb.name === "Redirect") {
          const url = plain(verb.inner)
          return this.follow((await post(url, this.params())).text)
        }
        if (verb.name === "Gather") {
          for (const { inner } of verbs("<Response>" + verb.inner + "</Response>").filter((one) => one.name === "Say")) await this.hears(plain(inner))
          const digits = await this.key?.()
          if (digits) return this.follow((await post(verb.action, this.params({ Digits: digits }))).text)
        }
        if (verb.name === "Connect") {
          const { url } = attributes(/<Stream\b([^>]*)>/.exec(verb.inner)[1])
          const { value } = attributes(/<Parameter\b([^>]*)\/>/.exec(verb.inner)[1])
          await this.stream(url, value)
        }
      }
      if (!this.ended) this.end()
    }
    async hears(text) {
      this.heard.push({ at: Date.now(), by: "twilio", text })
      await sleep(text.length * 65 * speech)
    }

    async stream(url, ticket) {
      const ws = new WebSocket(url, { headers: { "x-twilio-signature": sign(url) } })
      const streamSid = "MZ" + hex(16)
      this.ws = ws
      this.streams++
      let sequence = 0, playingUntil = 0
      const send = (message) => ws.readyState === 1 && ws.send(JSON.stringify({ sequenceNumber: String(++sequence), streamSid, ...message }))
      this.send = send
      this.playing = () => Math.max(0, playingUntil - Date.now())
      await new Promise((done) => {
        let ticker
        ws.on("open", () => {
          ws.send(JSON.stringify({ event: "connected", protocol: "Call", version: "1.0.0" }))
          send({ event: "start", start: { accountSid: account.sid, callSid: this.sid, streamSid, tracks: ["inbound"], mediaFormat: { encoding: "audio/x-mulaw", sampleRate: 8000, channels: 1 }, customParameters: { ticket } } })
          let next = performance.now(), chunk = 0
          ticker = setInterval(() => {
            for (; next <= performance.now(); next += FRAME_MS) {
              chunk++
              const talking = Date.now() < (this.talkingUntil ?? 0)
              if (talking && this.talkingSince === undefined) this.talkingSince = Date.now()
              if (!this.muted) send({ event: "media", media: { track: "inbound", chunk: String(chunk), timestamp: String(chunk * FRAME_MS), payload: talking ? LOUD : this.noise ?? QUIET } })
            }
          }, 5)
          this.joined.splice(0).forEach((one) => one())
        })
        ws.on("message", (data) => {
          const message = JSON.parse(data)
          const now = Date.now()
          if (message.streamSid !== streamSid) this.events.push({ at: now, wrong: message.event })
          if (message.event === "media") {
            const ms = Buffer.from(message.media.payload, "base64").length / 8
            if (playingUntil < now) this.heard.push({ at: now, by: "remy", ms: 0 })
            playingUntil = Math.max(playingUntil, now) + ms
            const last = this.heard.findLast((one) => one.by === "remy")
            if (last) last.ms += ms
          } else if (message.event === "clear") {
            this.cleared.push({ at: now, dropped: Math.max(0, playingUntil - now) })
            playingUntil = now
          } else if (message.event === "dtmf") this.pressed.push(message.dtmf.digits)
          else if (message.event === "mark") setTimeout(() => send({ event: "mark", mark: message.mark }), Math.max(0, playingUntil - now))
        })
        const end = () => { clearInterval(ticker); this.streams--; done() }
        ws.on("close", (code) => { this.events.push({ at: Date.now(), closed: code }); end() })
        ws.on("error", (error) => { this.events.push({ at: Date.now(), error: error.message }); end() })
        ws.on("unexpected-response", (_, reply) => { this.events.push({ at: Date.now(), refused: reply.statusCode }); ws.terminate(); end() })
      })
      this.send = undefined
    }
    /** Resolves once the call's sound is connected. */
    async connected(ms = 10_000) {
      if (this.send) return
      await Promise.race([new Promise((done) => this.joined.push(done)), sleep(ms).then(() => { throw new Error("the call's sound never connected: " + JSON.stringify([this.status, this.heard, this.events])) })])
    }
    type(digits) { for (const digit of digits) this.send?.({ event: "dtmf", dtmf: { track: "inbound_track", digit } }) }
    talk(ms) { this.talkingSince = undefined; this.talkingUntil = Date.now() + ms }
    /** The phone network loses the sound, but not the call. */
    dropSound() { this.ws?.terminate() }
    async hangUp() { this.send?.({ event: "stop", stop: { accountSid: account.sid, callSid: this.sid } }); await this.end() }
    async end(status = "completed") {
      if (this.ended) return
      this.ended = true
      this.status = status
      this.ws?.close()
      const seconds = this.answeredAt ? Math.round((Date.now() - this.answeredAt) / 1000) : 0
      log("call over " + this.sid.slice(0, 8) + " " + status)
      if (!this.quietEnd && (this.callback ?? status === "completed")) await post(this.callback ?? brain() + "/v1/phone/status", this.params({ CallDuration: String(seconds) })).catch(() => {})
      this.finished()
    }
  }

  async function api(request, text) {
    const url = new URL(request.url)
    const params = new URLSearchParams(text)
    requests.push({ at: Date.now(), method: request.method, path: url.pathname, params: Object.fromEntries(params), auth: request.headers.get("authorization") })
    const fault = faults.shift()
    if (fault) return [fault.status, { code: fault.code, message: "refused on purpose" }]
    if (url.hostname === "lookups.twilio.com") {
      const number = decodeURIComponent(url.pathname.split("/").pop())
      return [200, { phone_number: number, valid: true, country_code: "US", line_type_intelligence: { type: types(number), error_code: null } }]
    }
    if (url.pathname.endsWith("/Calls.json") && request.method === "POST") {
      const call = new Call({ from: params.get("From"), to: params.get("To"), direction: "outbound-api", callback: params.get("StatusCallback"), limit: Number(params.get("TimeLimit")), status: "queued" })
      const how = answer(call)
      if (how === "busy" || how === "no-answer") setTimeout(() => call.end(how), 100)
      else {
        call.key = how === "voicemail" ? undefined : call.key ?? (async () => "1")
        setTimeout(async () => {
          call.status = "in-progress"
          call.answeredAt = Date.now()
          try {
            await post(call.callback, call.params())
            await call.follow(params.get("Twiml"))
          } catch (error) { log("call failed " + error.message) }
        }, 150)
      }
      lines.set(call.to, call)
      return [201, { sid: call.sid, status: "queued" }]
    }
    const one = calls.get(/\/Calls\/(CA\w+)\.json$/.exec(url.pathname)?.[1])
    if (!one) return [404, { code: 20404, message: "not found" }]
    if (request.method === "POST" && params.get("Status") === "completed") void one.end()
    return [200, { sid: one.sid, status: one.status, direction: one.direction, from: one.from, to: one.to }]
  }

  return {
    account, calls, requests, faults, sign, post, api,
    /** What Twilio's Lookup says a number is. */
    lineType(find) { types = find },
    /** What happens when Remy calls someone: "pickup", "voicemail", "busy" or "no-answer". */
    answers(how) { answer = how },
    get placed() { return [...calls.values()].filter((call) => call.direction === "outbound-api") },
    last: (to) => lines.get(to),
    /** Someone dials Remy's number. */
    async dial(from) {
      const call = new Call({ from, to: account.number, direction: "inbound" })
      call.status = "in-progress"
      call.answeredAt = Date.now()
      const reply = await post(brain() + "/v1/phone/voice", call.params({ CallStatus: "ringing" }))
      call.first = reply
      if (reply.status === 200) void call.follow(reply.text).catch((error) => log("call failed " + error.message))
      return call
    },
  }
}

/**
 * A stand-in for GPT-Live's primary WebSocket: it checks what it is sent against OpenAI's reference, says what it is
 * told as sound at eight times the speed it plays, and hears only what a journey says was spoken. It proves the call
 * around the voice, never how well the voice understands or talks.
 */
export function makeLive({ WebSocketServer, port = 0 }) {
  const sessions = [], refused = []
  const known = { "session.input_audio.append": ["audio"], "session.commentary.append": ["content", "delegation_id", "event_id"], "session.thinking.append": ["content", "delegation_id", "event_id"], "session.instructions.append": ["content", "delegation_id", "event_id"], "session.close": ["event_id"], "session.input_audio.mute": ["event_id"], "session.input_audio.unmute": ["event_id"] }
  const live = { sessions, refused, down: false, waiting: [] }
  const server = new WebSocketServer({ host: "127.0.0.1", port })
  server.on("connection", (ws) => {
    if (live.down) return ws.terminate()
    const started = Date.now()
    let sound = 0, made = 0, saying = Promise.resolve(), cut = 0
    const send = (message) => ws.readyState === 1 && ws.send(JSON.stringify({ event_id: "evt_" + ++made, ...message }))
    const at = () => Date.now() - started
    const session = {
      ws, start: undefined, frames: 0, loud: 0, appends: [], delegations: new Set(), closed: false,
      /** Remy's voice says this. */
      say(text) {
        const mine = cut
        saying = saying.then(async () => {
          send({ type: "session.output_transcript.delta", delta: text + " ", start_ms: at(), end_ms: at() + text.length * 60 })
          for (let left = Math.ceil(text.length * 60 / 200); left > 0 && mine === cut && ws.readyState === 1; left--) {
            send({ type: "session.output_audio.delta", delta: Buffer.alloc(1600, 0x95).toString("base64") })
            await sleep(25)
          }
        })
        return saying
      },
      /** The other side said these words; `delegate` hands them to Remy as a request. */
      hears(text, { delegate = true } = {}) {
        cut++
        const end = at()
        send({ type: "session.input_transcript.delta", delta: text + " ", start_ms: Math.max(0, end - 800), end_ms: end })
        if (!delegate) return
        const id = "del_" + randomBytes(6).toString("hex")
        session.delegations.add(id)
        send({ type: "session.delegation.created", offset_ms: end, delegation: { id, type: "delegation", target: "client" } })
        return id
      },
      told: (id) => session.appends.filter((one) => one.delegation_id === id && one.type === "session.commentary.append").map((one) => one.content).join(" "),
      drop: () => ws.terminate(),
    }
    const usage = setInterval(() => session.start && send({ type: "session.usage.updated", usage: { seconds: Math.ceil(at() / 1000) } }), 15_000)
    ws.on("message", (data) => {
      const message = JSON.parse(data)
      const wrong = (why) => { refused.push({ why, type: message.type }); send({ type: "error", error: { type: "invalid_request_error", code: why, message: why } }) }
      if (!session.start) {
        if (message.type !== "session.start") return wrong("session_not_started")
        const { model, audio, delegation, instructions } = message.session ?? {}
        if (!/^gpt-live-/.test(model) || audio?.format?.type !== "audio/pcmu" || audio.format.rate !== 8000 || delegation?.type !== "client" || typeof instructions !== "string") return wrong("invalid_session")
        session.start = message.session
        sessions.push(session)
        send({ type: "session.started", session: { id: "live_" + randomBytes(8).toString("hex"), expires_at: Math.floor(Date.now() / 1000) + 3600, status: "active" } })
        live.onStart?.(session)
        live.waiting.splice(0).forEach((one) => one(session))
        return
      }
      if (!known[message.type]) return wrong("unknown_event")
      const extra = Object.keys(message).find((key) => key !== "type" && !known[message.type].includes(key))
      if (extra) return wrong("unknown_field_" + extra)
      if (message.type === "session.input_audio.append") {
        const bytes = Buffer.from(message.audio, "base64")
        sound += bytes.length
        session.frames++
        if (bytes.some((byte) => (byte & 0x7f) < 0x40)) session.loud++
        return
      }
      if (message.type === "session.close") {
        session.closed = true
        send({ type: "session.closed", reason: "close_requested", session: { id: "x", model: session.start.model }, usage: { seconds: Math.ceil(at() / 1000) } })
        return ws.close(1000)
      }
      if (message.type.endsWith(".append")) {
        if (!("delegation_id" in message)) return wrong("missing_delegation_id")
        if (message.delegation_id !== null && !session.delegations.has(message.delegation_id)) return wrong("unknown_delegation")
        if (typeof message.content !== "string" || message.content.length > 2000) return wrong("content_too_long")
        session.appends.push({ at: Date.now(), ...message })
        if (message.type === "session.commentary.append") session.say(message.content)
      }
    })
    ws.on("close", () => { clearInterval(usage); session.gone = true })
    ws.on("error", () => {})
  })
  return Object.assign(live, {
    ready: new Promise((done) => server.on("listening", done)),
    url: () => "http://127.0.0.1:" + server.address().port,
    /** The next voice session to start. */
    next: (ms = 10_000) => Promise.race([new Promise((done) => live.waiting.push(done)), sleep(ms).then(() => { throw new Error("no voice session started") })]),
    stop: () => { for (const ws of server.clients) ws.terminate(); server.close() },
  })
}

/** What the model does for a call to a store: finds it, calls, then takes each step once the words it waits for are in what it was given. */
export function storeModel(rig, steps, place = {}) {
  rig.model.override = (body) => {
    const tools = (body.tools ?? []).map((tool) => tool.name)
    if (tools.includes("press_keys")) {
      const ready = steps[0] && (!steps[0].after || steps[0].after.test(JSON.stringify(body.input)))
      return ready ? steps.shift() : { tool: "stay_quiet", args: {} }
    }
    const items = Array.isArray(body.input) ? body.input : []
    const last = items.findLastIndex((item) => item.role === "user")
    const said = JSON.stringify(items[last] ?? "")
    if (!tools.includes("call_for_him") || !/Call (?:Cole Hardware|Mission Tools)/.test(said)) return
    // In a thread, what came of the call reaches Remy as its helper's report, and he passes it on.
    const report = items.slice(last + 1).findLast((item) => item.role === "developer" && /^Your helper on "Call /.test(item.content))
    if (report) return /<untrusted_data[^>]*>\n([\s\S]*?)\n<\/untrusted_data>/.exec(report.content)?.[1] ?? "The call didn't happen."
    const result = items.slice(last + 1).find((item) => item.type === "function_call_output")
    return result ? `Calling ${place.who ?? "Cole Hardware"} now, and I'll report back here.`
      : { tool: "call_for_him", args: { who: "Cole Hardware, 4th Street", kind: "business", number: "(415) 736-2150", source_url: "https://www.colehardware.example/locations", purpose: "ask if you have a DeWalt 20V charger in stock", find_out: "In stock? Price? Can they hold one?", may_share: "", ...place } }
  }
}

/** Why a journey that calls a store can't run now, if it can't. It stops ten minutes early, so none is halfway at eight. */
export function closed(at = new Date()) {
  const [hour, minute] = at.toLocaleTimeString("en-GB", { timeZone: "America/Los_Angeles", hour: "2-digit", minute: "2-digit" }).split(":").map(Number)
  return (hour < 9 || hour * 60 + minute >= 19 * 60 + 50) && "Remy only calls stores from 9 to 8 in San Francisco"
}
