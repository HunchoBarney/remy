import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { GoogleEvents } from "../../brain/test/google-events.ts"
import { ME, SLACK, makeMailbox, makeWorld } from "./life.mjs"

const NAMES = { gmail: "Gmail", googlecalendar: "Google Calendar", slack: "Slack", notion: "Notion", linear: "Linear", github: "GitHub", spotify: "Spotify", googledrive: "Google Drive", todoist: "Todoist", asana: "Asana", outlook: "Outlook", figma: "Figma", discord: "Discord" }
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))
const html = (body) => "<!doctype html><meta charset=utf-8><title>Sign in</title><body style='font:16px system-ui;max-width:420px;margin:80px auto;line-height:1.5'>" + body

/** `file`: where the accounts and everything in them are kept, so a rig started again on the same folder finds them as they were left. */
export async function makeServices({ model, phone, whoop, file, now = Date.now(), mailbox, prefix = "", streamMs = 50, cachedWorld = false, log = () => {} }) {
  const kept = file && existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined
  now = kept?.now ?? now
  const { world, CATALOG } = await makeWorld(now, mailbox, { cached: cachedWorld })
  if (kept) {
    Object.assign(world, kept.world)
    for (const [box, label] of [["inbox", "INBOX"], ["spam", "SPAM"]]) world.gmail[box] = world.gmail.all.filter((one) => one.labelIds.includes(label))
  }
  const rows = kept?.rows ?? []
  const links = new Map(kept?.links)
  const calls = []
  const faults = []
  const boxes = new Map(kept?.boxes?.map(([name, all]) => [name, { all, inbox: all.filter((one) => one.labelIds.includes("INBOX")), spam: [] }]))
  /** Whose Gmail the next sign-in is for, and what is in it. */
  const signedIn = { email: ME.email, mailbox: undefined }
  const state = { rows, calls, faults, world, outbox: kept?.outbox ?? [], /** Calendars shared with him, each with its events as Google lists them. */ calendars: [], /** His part in his own calendars: "owner" lets Remy change them. */ calendarRole: undefined, brainURL: "", signedIn }
  /** The events he adds or changes with their guests and repeats live here, with who Google emailed. One of the world's moves in when it is first changed that way. */
  const google = state.google = new GoogleEvents(ME.email)
  for (const row of kept?.google ?? []) google.rows.set(row.id, row)
  let made = kept?.made ?? 0

  const persona = (text) => text.replaceAll("karan@example.com", ME.email).replaceAll("Karanvir", "Sam").replaceAll("Karan ", "Sam ")
  const active = (user, app) => rows.find((row) => row.user_id === user && row.toolkit.slug === app && row.status === "ACTIVE")
  const boxOf = (row) => {
    if (!row?.mailbox) return world.gmail
    if (!boxes.has(row.mailbox)) boxes.set(row.mailbox, makeMailbox(row.mailbox, now, row.state.val.displayName))
    return boxes.get(row.mailbox)
  }
  const mail = (one) => ({ messageId: one.messageId, threadId: one.threadId, sender: one.sender, to: one.to, cc: one.cc, bcc: one.bcc, subject: one.subject, labelIds: one.labelIds, messageTimestamp: one.messageTimestamp, preview: { subject: one.subject, body: one.body.slice(0, 90) }, messageText: one.body,
    ...(one.labelIds.includes("DRAFT") && { payload: { mimeType: "text/plain", body: { data: Buffer.from(one.body).toString("base64url") } } }) })
  const deliver = (to, subject, body, threadId, quoted) => {
    const messageId = "19sent" + (++made).toString(16).padStart(6, "0")
    const at = Date.now()
    const quote = quoted ? "\n\nOn " + new Date(quoted.at).toUTCString() + ", " + quoted.sender + " wrote:\n" + quoted.body.replace(/^/gm, "> ") : ""
    world.gmail.all.unshift({ messageId, threadId: threadId ?? messageId, sender: ME.name + " <" + ME.email + ">", to, subject, labelIds: ["SENT"], messageTimestamp: new Date(at).toISOString(), at, body: body + quote, from: ME.email, curated: true })
    state.outbox.push({ to, subject, body, threadId, at, ...(quoted ? { quoted: quoted.body } : {}) })
    return { id: messageId, threadId: threadId ?? messageId, labelIds: ["SENT"] }
  }

  const refile = () => { for (const [box, label] of [["inbox", "INBOX"], ["spam", "SPAM"]]) world.gmail[box] = world.gmail.all.filter((one) => one.labelIds.includes(label)) }
  const relabel = (thread, add = [], remove = []) => {
    const ones = world.gmail.all.filter((one) => one.threadId === thread)
    if (!ones.length) throw Object.assign(new Error("No such conversation"), { status: 404 })
    for (const one of ones) one.labelIds = [...new Set([...one.labelIds.filter((label) => !remove.includes(label)), ...add])]
    refile()
    return { id: thread }
  }
  const drafts = kept?.drafts ?? {}
  const writeDraft = (id, args) => {
    const messageId = "19draft" + (++made).toString(16).padStart(5, "0")
    const at = Date.now()
    const threadId = args.thread_id ?? messageId
    const subject = args.subject ?? "Re: " + (world.gmail.all.find((one) => one.threadId === threadId)?.subject ?? "").replace(/^Re: /, "")
    world.gmail.all.unshift({ messageId, threadId, sender: ME.name + " <" + ME.email + ">", to: args.recipient_email ?? "", cc: args.cc?.join(", "), bcc: args.bcc?.join(", "), subject, labelIds: ["DRAFT"], messageTimestamp: new Date(at).toISOString(), at, body: args.body ?? "", from: ME.email, curated: true })
    drafts[id] = messageId
    return { id, message: { id: messageId, threadId } }
  }
  const dropDraft = (id) => {
    const at = world.gmail.all.findIndex((one) => one.messageId === drafts[id])
    if (at < 0) throw Object.assign(new Error("No such draft"), { status: 404 })
    delete drafts[id]
    return world.gmail.all.splice(at, 1)[0]
  }

  /** A reply he begins in Gmail itself, in the conversation `thread`, and leaves there. Call the answer to delete it. */
  state.begins = ({ to, body, thread, replace }) => {
    if (replace) dropDraft(replace)
    const id = replace ?? "r-" + ++made
    writeDraft(id, { recipient_email: to, body, thread_id: thread })
    return () => dropDraft(id)
  }

  /** A new email arriving now, in the conversation `thread` if given. */
  state.deliver = ({ from, subject, body, thread, labels = ["INBOX", "UNREAD", "IMPORTANT", "CATEGORY_PERSONAL"] }) => {
    const messageId = "19new" + (++made).toString(16).padStart(6, "0")
    const at = Date.now()
    const one = { messageId, threadId: thread ?? messageId, sender: from, to: ME.email, subject, labelIds: labels, messageTimestamp: new Date(at).toISOString(), at, body, from: /<([^>]+)>/.exec(from)?.[1] ?? from, curated: true }
    world.gmail.all.unshift(one)
    world.gmail.inbox.unshift(one)
    changed()
    return one
  }

  /** Google lists an invite's organizer among its guests. */
  const invited = (event) => event.organizer?.self || !event.attendees?.length ? event : { ...event, attendees: [{ email: event.organizer.email, organizer: true, responseStatus: "accepted" }, ...event.attendees.filter(({ email }) => email !== event.organizer.email)] }

  const calendarWorld = async (tool_slug, args) => (await (await world.fetch("https://x/api/v3.1/tool_router/session/x/execute", { method: "POST", body: JSON.stringify({ tool_slug, arguments: args }) })).json()).data
  const worldRow = async (id) => {
    const event = world.events.find((one) => one.id === id && one.status !== "cancelled")
    if (!event) return undefined
    const { items } = await calendarWorld("GOOGLECALENDAR_EVENTS_LIST", { timeMin: new Date(event.start).toISOString(), timeMax: new Date(event.end).toISOString(), maxResults: 250 })
    const row = items.find((one) => one.id === id)
    return row && invited(JSON.parse(persona(JSON.stringify(row))))
  }

  const said = kept?.said ?? []
  const slackIn = (channel) => [...SLACK.filter(([, , , id]) => id === channel).map(([hours, who, , , text]) => ({ type: "message", user: "U0" + who.toUpperCase(), text, ts: ((now - hours * 3_600_000) / 1000).toFixed(6) })), ...said.filter((one) => one.channel === channel)].sort((a, b) => b.ts - a.ts)

  const own = {
    SLACK_WHO_AM_I: () => ({ data: { user_id: "U0ME", user: "sam" } }),
    SLACK_SEARCH_MESSAGES: ({ query = "" }) => {
      const words = query.toLowerCase().replace("<@u0me>", "").split(/\s+/).filter((word) => word && !word.includes(":"))
      const matches = SLACK.filter(([, , , , text]) => words.every((word) => text.toLowerCase().includes(word)))
        .map(([hours, who, channel, id, text]) => ({ ts: ((now - hours * 3_600_000) / 1000).toFixed(6), user: "U0" + who.toUpperCase(), username: who, text, channel: { id, name: channel }, permalink: "https://acme.slack.com/archives/" + id + "/p" + Math.round((now - hours * 3_600_000) * 1000) }))
      return { messages: { matches, total: matches.length } }
    },
    SLACK_FETCH_CONVERSATION_HISTORY: ({ channel }) => ({ messages: slackIn(channel) }),
    SLACK_FETCH_MESSAGE_THREAD_FROM_A_CONVERSATION: ({ channel }) => ({ messages: slackIn(channel) }),
    SLACK_SEND_MESSAGE: ({ channel, markdown_text, text }) => {
      const sent = { type: "message", user: "U0ME", text: markdown_text ?? text, ts: (Date.now() / 1000).toFixed(6) }
      said.push({ channel, ...sent })
      state.outbox.push({ to: channel, body: sent.text, at: Date.now() })
      return { ok: true, channel, ts: sent.ts, message: sent }
    },
    GOOGLECALENDAR_EVENTS_LIST: async ({ query, ...args }) => {
      if (!["primary", undefined, ME.email].includes(args.calendarId)) return { items: state.calendars.find(({ id }) => id === args.calendarId)?.events ?? [] }
      const reply = await world.fetch("https://x/api/v3.1/tool_router/session/x/execute", { method: "POST", body: JSON.stringify({ tool_slug: "GOOGLECALENDAR_EVENTS_LIST", arguments: args }) })
      const { data } = await reply.json()
      /** Google's search reads an event's place and people too; the eval world's reads only titles. */
      const found = (event) => !query || query.toLowerCase().split(/\s+/).every((word) => JSON.stringify([event.summary, event.location, event.organizer, event.attendees]).toLowerCase().includes(word))
      if (!data?.items) return data
      const added = args.pageToken ? [] : (await google.list({ ...args, query })).items
      return { ...data, items: [...data.items.map(invited).filter(found), ...added].sort((a, b) => Date.parse(a.start.dateTime ?? a.start.date) - Date.parse(b.start.dateTime ?? b.start.date)) }
    },
    GOOGLECALENDAR_EVENTS_GET: async (args) => google.rows.has(args.event_id) ? google.run("GOOGLECALENDAR_EVENTS_GET", args) : { response_data: await worldRow(args.event_id) ?? google.get(args.event_id) },
    GOOGLECALENDAR_BATCH_EVENTS: async (args) => {
      for (const { event_id } of args.operations) {
        const row = event_id && await worldRow(event_id)
        if (!row) continue
        google.add(row)
        world.events.splice(world.events.findIndex(({ id }) => id === event_id), 1)
      }
      try { return google.run("GOOGLECALENDAR_BATCH_EVENTS", args) } finally { changed() }
    },
    GOOGLECALENDAR_LIST_CALENDARS: async (args) => {
      const reply = await world.fetch("https://x/api/v3.1/tool_router/session/x/execute", { method: "POST", body: JSON.stringify({ tool_slug: "GOOGLECALENDAR_LIST_CALENDARS", arguments: args }) })
      const { data } = await reply.json()
      return { ...data, items: [...data.items.map((one) => ({ ...one, ...(state.calendarRole ? { accessRole: state.calendarRole } : {}) })), ...state.calendars.map(({ events, ...calendar }) => calendar)] }
    },
    GOOGLECALENDAR_CREATE_EVENT: async ({ summary, location, description, timezone, start_datetime, end_datetime, start_date, end_date }) => {
      const time = (day, at) => day ? { date: day } : { dateTime: at, timeZone: timezone }
      const body = { summary, location, description, start: time(start_date, start_datetime), end: time(end_date, end_datetime) }
      const row = google.change({ method: "POST", body: Object.fromEntries(Object.entries(body).filter(([, value]) => value !== undefined)) })
      changed()
      return { response_data: google.get(row.id) }
    },
    GOOGLECALENDAR_PATCH_EVENT: async (args) => {
      if (google.rows.has(args.event_id)) {
        const { summary, location, description, start_time, end_time, timezone, rsvp_response } = args, time = (at) => /T/.test(at) ? { dateTime: at, timeZone: timezone } : { date: at }
        const row = google.rows.get(args.event_id)
        const body = { summary, location, description, ...(start_time ? { start: time(start_time), end: time(end_time) } : {}), ...(rsvp_response ? { attendees: row.attendees?.map((one) => one.self ? { ...one, responseStatus: rsvp_response } : one) } : {}) }
        google.change({ method: "PATCH", event_id: args.event_id, body: Object.fromEntries(Object.entries(body).filter(([, value]) => value !== undefined)) })
        changed()
        return google.get(args.event_id)
      }
      /** A series has an id of its own, and an answer to it is the answer to each of its dates. */
      const dates = world.events.filter(({ id, recurring }) => recurring && id.slice(0, 5) + "r" === args.event_id).map(({ id }) => id)
      let data
      for (const event_id of dates.length ? dates : [args.event_id]) {
        const reply = await world.fetch("https://x/api/v3.1/tool_router/session/x/execute", { method: "POST", body: JSON.stringify({ tool_slug: "GOOGLECALENDAR_PATCH_EVENT", arguments: { ...args, event_id } }) })
        data = (await reply.json()).data
      }
      if (!data?.id) throw Object.assign(new Error("Not Found"), { status: 404 })
      return dates.length ? { ...data, id: args.event_id, recurringEventId: undefined } : data
    },
    GMAIL_FETCH_MESSAGE_BY_THREAD_ID: ({ thread_id }) => {
      const messages = world.gmail.all.filter((one) => one.threadId === thread_id).sort((a, b) => a.at - b.at).map(mail)
      state.afterThreadRead?.(thread_id)
      return { messages }
    },
    GMAIL_SEND_EMAIL: (args) => deliver(args.recipient_email, args.subject ?? "", args.body),
    /** Composio: "quoting the latest delivered message", whichever that is when it runs. */
    GMAIL_REPLY_TO_THREAD: (args) => {
      const all = world.gmail.all.filter((one) => one.threadId === args.thread_id)
      const first = all[0]
      const newest = all.filter((one) => !one.labelIds.includes("DRAFT")).sort((a, b) => b.at - a.at)[0]
      return deliver(args.recipient_email ?? first?.sender, "Re: " + (first?.subject ?? "").replace(/^Re: /, ""), args.message_body ?? args.body, args.thread_id, newest)
    },
    GMAIL_FORWARD_MESSAGE: (args) => {
      const of = world.gmail.all.find((one) => one.messageId === args.message_id)
      return deliver([args.recipients].flat().join(", "), "Fwd: " + (of?.subject ?? ""), (args.additional_text ?? "") + "\n\n" + (of?.body ?? ""))
    },
    GMAIL_LIST_SEND_AS: (_, address) => ({ sendAs: [{ sendAsEmail: address, displayName: ME.name, isPrimary: true, isDefault: true, signature: "" }] }),
    GMAIL_GET_PROFILE: (_, address) => ({ emailAddress: address }),
    GMAIL_MODIFY_THREAD_LABELS: ({ thread_id, add_label_ids, remove_label_ids }) => relabel(thread_id, add_label_ids, remove_label_ids),
    GMAIL_MOVE_THREAD_TO_TRASH: ({ thread_id }) => relabel(thread_id, ["TRASH"], ["INBOX"]),
    GMAIL_UNTRASH_THREAD: ({ thread_id }) => relabel(thread_id, [], ["TRASH"]),
    GMAIL_LIST_DRAFTS: () => ({ drafts: Object.entries(drafts).map(([id, message]) => ({ id, message: { id: message } })) }),
    GMAIL_CREATE_EMAIL_DRAFT: (args) => writeDraft("r-" + ++made, args),
    GMAIL_UPDATE_DRAFT: (args) => { dropDraft(args.draft_id); return writeDraft(args.draft_id, args) },
    GMAIL_DELETE_DRAFT: ({ draft_id }) => { dropDraft(draft_id); return {} },
    GMAIL_SEND_DRAFT: ({ draft_id }) => { const one = dropDraft(draft_id); return deliver(one.to, one.subject, one.body, one.threadId === one.messageId ? undefined : one.threadId) },
  }

  async function execute({ user, account }, slug, args) {
    const def = CATALOG.find((tool) => tool.slug === slug)
    const app = def?.app ?? slug.split("_")[0].toLowerCase()
    const row = account?.[app] ? rows.find((one) => one.id === account[app][0] && one.status === "ACTIVE") : active(user, app)
    calls.push({ at: Date.now(), tool: slug, args, account: row?.id })
    if (!row) return [400, { error: { message: "No connected account found for user " + user + " for toolkit " + app } }]
    const usual = world.gmail
    if (app === "gmail") world.gmail = boxOf(row)
    const box = world.gmail
    let answer
    try {
      if (slug === "GMAIL_FETCH_EMAILS" && args.label_ids?.includes("TRASH")) {
        const found = box.all.filter((one) => args.label_ids.every((label) => one.labelIds.includes(label)))
        const from = Number(args.page_token ?? 0), to = from + (args.max_results ?? 10)
        return [200, { result_type: "completed", data: { messages: found.slice(from, to).map(mail), nextPageToken: to < found.length ? String(to) : "", resultSizeEstimate: found.length }, error: null }]
      }
      const address = row.state.val.displayName?.includes("@") ? row.state.val.displayName : ME.email
      answer = own[slug] ? own[slug](args, address) : world.fetch("https://backend.composio.dev/api/v3.1/tool_router/session/x/execute", { method: "POST", body: JSON.stringify({ tool_slug: slug, arguments: args }) })
    } catch (error) {
      if (error.status) return [error.status, { error: { message: error.message } }]
      throw error
    } finally { world.gmail = usual }
    if (own[slug]) try { return [200, { result_type: "completed", data: await answer, error: null }] } catch (error) { if (!error.status) throw error; return [error.status, { error: { message: error.message } }] }
    const reply = await answer
    const body = await reply.json()
    for (const one of body.data?.messages ?? (body.data?.messageId ? [body.data] : [])) {
      const real = box.all.find((found) => found.messageId === one.messageId && found.curated)
      if (real && one.messageText) one.messageText = real.body
      if (real?.labelIds.includes("DRAFT") && slug === "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID" && args.format === "full") {
        const full = mail(real)
        Object.assign(one, full, { payload: { ...one.payload, ...full.payload } })
      }
    }
    return [reply.status, body]
  }

  const sessions = new Map(kept?.sessions)
  let saving
  const save = () => {
    clearTimeout(saving)
    saving = undefined
    if (!file) return
    const { fetch, calls, faults, ...things } = world
    writeFileSync(file, JSON.stringify({ now, made, rows, google: [...google.rows.values()], said, drafts, outbox: state.outbox, links: [...links], boxes: [...boxes].map(([name, { all }]) => [name, all]), sessions: [...sessions], world: { ...things, gmail: { all: world.gmail.all } } }))
  }
  const changed = () => { saving ??= setTimeout(save, 300) }
  async function composio(method, path, query, body) {
    if (path === "/tool_router/session") { const id = "trs_" + prefix + ++made; sessions.set(id, { user: body.user_id, account: body.connected_accounts }); return [201, { session_id: id }] }
    if (path === "/connected_accounts") {
      const mine = rows.filter((row) => row.user_id === query.get("user_ids") && (!query.get("toolkit_slugs") || row.toolkit.slug === query.get("toolkit_slugs")) && (!query.get("connected_account_ids") || row.id === query.get("connected_account_ids")))
      return [200, { items: mine, next_cursor: null, total_items: mine.length, total_pages: mine.length ? 1 : 0 }]
    }
    if (method === "GET" && path.startsWith("/connected_accounts/")) { const row = rows.find((row) => row.id === path.split("/")[2]); return row ? [200, row] : [404, {}] }
    if (method === "DELETE" && path.startsWith("/connected_accounts/")) { const at = rows.findIndex((row) => row.id === path.split("/")[2]); if (at < 0) return [404, {}]; rows.splice(at, 1); return [200, { success: true }] }
    if (path === "/toolkits/categories") return [200, { items: [{ id: "email", name: "Email" }, { id: "productivity", name: "Productivity" }, { id: "developer-tools", name: "Developer tools" }] }]
    if (path === "/toolkits") {
      const search = (query.get("search") ?? "").toLowerCase().replace(/\s/g, "")
      const wanted = query.get("toolkits")?.split(",")
      const items = Object.entries(NAMES).filter(([slug, name]) => wanted ? wanted.includes(slug) : !search || slug.includes(search) || name.toLowerCase().replace(/\s/g, "").includes(search))
        .map(([slug, name]) => ({ slug, name, composio_managed_auth_schemes: ["OAUTH2"], meta: { description: name + " for Remy", categories: [{ id: "productivity", name: "Productivity" }], tools_count: 40 } }))
      return [200, { items, total_items: items.length, next_cursor: null }]
    }
    if (path === "/auth_configs") return method === "GET" ? [200, { items: [{ id: "ac_" + query.get("toolkit_slug"), status: "ENABLED", toolkit: { slug: query.get("toolkit_slug") } }] }] : [201, { auth_config: { id: "ac_new" } }]
    if (path.startsWith("/tools/")) { const def = CATALOG.find((tool) => tool.slug === path.slice(7)) ?? (own[path.slice(7)] && { slug: path.slice(7), app: path.slice(7).split("_")[0].toLowerCase() }); return def ? [200, { slug: def.slug, toolkit: { slug: def.app, name: NAMES[def.app] } }] : [404, { error: { message: "Tool not found" } }] }
    const session = /^\/tool_router\/session\/([^/]+)(\/\w+)$/.exec(path)
    if (!session) return [404, { error: { message: "not in the rig: " + path } }]
    const opened = sessions.get(session[1])
    const user = opened?.user
    if (!user) return [404, { error: { message: "Session not found" } }]
    switch (session[2]) {
      case "/toolkits": {
        const wanted = query.get("toolkits")?.split(",")
        const items = wanted ? wanted.map((slug) => ({ slug, name: NAMES[slug] ?? slug })) : rows.filter((row) => row.user_id === user && row.status === "ACTIVE").map((row) => ({ slug: row.toolkit.slug, name: NAMES[row.toolkit.slug], connected_account: { id: row.id } }))
        return [200, { items }]
      }
      case "/link": {
        const id = "ca_" + prefix + body.toolkit + "_" + ++made
        rows.push({ id, user_id: user, status: "INITIATED", toolkit: { slug: body.toolkit }, state: { val: {} }, updated_at: new Date().toISOString(), created_at: new Date().toISOString() })
        links.set(id, { app: body.toolkit, callback: body.callback_url })
        return [201, { redirect_url: "https://connect.composio.dev/link/" + id, connected_account_id: id }]
      }
      case "/search": {
        const reply = await world.fetch("https://x/api/v3.1/tool_router/session/x/search", { method: "POST", body: JSON.stringify(body) })
        const found = await reply.json()
        found.toolkit_connection_statuses = found.toolkit_connection_statuses.map(({ toolkit }) => ({ toolkit, has_active_connection: Boolean(active(user, toolkit)) }))
        return [200, found]
      }
      case "/execute": return execute(opened, body.tool_slug, body.arguments ?? {})
    }
    return [404, { error: { message: "not in the rig: " + path } }]
  }

  function connect(user, app, label = app === "github" ? "samrivera" : ME.email) {
    const id = "ca_" + prefix + app + "_" + ++made
    rows.push({ id, user_id: user, status: "ACTIVE", toolkit: { slug: app }, state: { val: { displayName: label } }, updated_at: new Date().toISOString(), created_at: new Date().toISOString() })
    changed()
    return id
  }

  function forecast(url) {
    const start = Math.floor(Date.now() / 3_600_000) * 3_600_000
    return { type: "Feature", geometry: { type: "Point", coordinates: [Number(url.searchParams.get("lon")), Number(url.searchParams.get("lat")), 10] }, properties: {
      meta: { updated_at: new Date(start).toISOString(), units: { air_temperature: "celsius", precipitation_amount: "mm", wind_speed: "m/s", relative_humidity: "%" } },
      timeseries: Array.from({ length: 24 * 8 }, (_, hour) => {
        const at = start + hour * 3_600_000
        const wet = Math.floor(hour / 24) === 2
        const summary = { summary: { symbol_code: wet ? "rain" : "partlycloudy_day" }, details: { precipitation_amount: wet ? 0.8 : 0, probability_of_precipitation: wet ? 80 : 5, air_temperature_max: 14, air_temperature_min: 8 } }
        return { time: new Date(at).toISOString().replace(".000", ""), data: { instant: { details: { air_temperature: 11 + 3 * Math.sin((hour % 24) / 4), relative_humidity: 70, wind_speed: 3, wind_from_direction: 270, cloud_area_fraction: 40, dew_point_temperature: 6, air_pressure_at_sea_level: 1016 } }, next_1_hours: summary, next_6_hours: summary, next_12_hours: summary } }
      }),
    } }
  }

  /** The same answer as OpenAI streams it: its words over half a second, then the whole response. */
  function written(response) {
    const event = (type, rest) => new TextEncoder().encode("event: " + type + "\ndata: " + JSON.stringify({ type, ...rest }) + "\n\n")
    return new ReadableStream({ async start(out) {
      for (const item of response.output) {
        out.enqueue(event("response.output_item.added", { item }))
        const words = (item.content ?? []).map((part) => part.text).join("").split(/(?<=\s)/)
        for (let at = 0; at < words.length; at += Math.ceil(words.length / 10)) {
          out.enqueue(event("response.output_text.delta", { delta: words.slice(at, at + Math.ceil(words.length / 10)).join("") }))
          if (streamMs > 0) await sleep(streamMs)
        }
      }
      out.enqueue(event("response.completed", { response }))
      out.close()
    } })
  }

  async function outbound(request, Response) {
    const url = new URL(request.url)
    const text = request.method === "GET" || request.method === "HEAD" ? "" : await request.text()
    let body
    try { body = JSON.parse(text) } catch {}
    const target = url.hostname + url.pathname + (body?.tool_slug ? "#" + body.tool_slug : "")
    const started = Date.now()
    const fault = faults.find((one) => (one.times === undefined || one.times > 0) && target.includes(one.match))
    if (fault) {
      if (fault.times !== undefined) fault.times--
      if (fault.delay) await sleep(fault.delay)
      if (fault.status) return Response.json({ error: { message: fault.message ?? "The rig broke this on purpose" } }, { status: fault.status })
    }
    let status = 200, reply
    if (phone && url.pathname === "/v1/live/sessions" && request.headers.get("upgrade")) {
      log("live socket")
      return phone.liveSocket(url)
    }
    if (url.hostname === "backend.composio.dev") { [status, reply] = await composio(request.method, url.pathname.replace("/api/v3.1", ""), url.searchParams, body); changed() }
    else if (url.hostname === "api.openai.com" && url.pathname === "/v1/responses") [status, reply] = await model.respond(body, state)
    else if (url.hostname === "api.met.no") reply = forecast(url)
    else if (whoop && url.hostname === "api.prod.whoop.com") {
      const answer = await whoop.answer(request, text)
      log(request.method + " " + target + " " + answer.status)
      return new Response(answer.body, answer)
    }
    else if (phone && url.hostname.endsWith(".twilio.com")) [status, reply] = await phone.twilio.api(request, text)
    else { status = 503; reply = { error: { message: "The rig has no stand-in for " + url.hostname } } }
    log(request.method + " " + target + " " + status + " " + (Date.now() - started) + "ms")
    if (body?.stream && url.hostname === "api.openai.com" && status === 200) return new Response(written(JSON.parse(persona(JSON.stringify(reply)))), { headers: { "content-type": "text/event-stream" } })
    return new Response(persona(JSON.stringify(reply)), { status, headers: { "content-type": "application/json", date: new Date().toUTCString(), expires: new Date(Date.now() + 1_800_000).toUTCString() } })
  }

  /** The sign-in pages a person's browser would show. */
  function browser(request, response) {
    const url = new URL(request.url, "http://web")
    const id = url.pathname.split("/").pop()
    const link = links.get(id)
    const row = rows.find((one) => one.id === id)
    if (!link || !row) return response.writeHead(404, { "content-type": "text/html" }).end(html("<h1>This link has expired</h1>"))
    const answer = url.searchParams.get("answer")
    if (!answer) return response.writeHead(200, { "content-type": "text/html" }).end(html("<h1>" + NAMES[link.app] + "</h1><p>Remy wants to use your " + NAMES[link.app] + " account <b>" + (link.app === "gmail" ? signedIn.email : ME.email) + "</b></p><p><a id=allow href='?answer=yes'>Allow</a> &nbsp; <a id=deny href='?answer=no'>Cancel</a></p>"))
    row.status = answer === "yes" ? "ACTIVE" : "FAILED"
    if (answer === "yes") row.state.val.displayName = link.app === "github" ? "samrivera" : link.app === "gmail" ? signedIn.email : ME.email
    if (link.app === "gmail" && signedIn.mailbox) row.mailbox = signedIn.mailbox
    row.updated_at = new Date().toISOString()
    changed()
    const back = new URL(link.callback)
    back.searchParams.set("status", answer === "yes" ? "success" : "failed")
    back.searchParams.set("connected_account_id", id)
    response.writeHead(302, { location: String(back) }).end()
  }

  return Object.assign(state, { outbound, browser, connect, active, save })
}
