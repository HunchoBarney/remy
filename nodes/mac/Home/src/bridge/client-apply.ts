import { cacheWeather } from "@/lib/weather"
import { clock } from "@/lib/clock"
import { shownDetail } from "@/lib/detail"
import { addNewer, keepAnswering, replyOf } from "@/lib/reply"
import { stepWords } from "@/lib/tool-words"
import { toast } from "sonner"
import { applyInventory, applySourceChecks, clearConnectionTracking, followFeedReading, scheduleConnectionCheck, updateConnectAttempt } from "./client-connections"
import { beginConnectionWait } from "./client-lifecycle"
import { billingUrl } from "./billing-url"
import { isNative } from "./native"
import { PHONE_FEATURE } from "./phone"
import { setHomeKey } from "./snapshot"
import { WHOOP_FEATURE } from "./whoop"
import {
  EVENT_SEARCH_PREFIX,
  FEED_CHECK_PREFIX,
  FEED_DETAIL_PREFIX,
  MAIL_SEARCH_PREFIX,
  RUN_STEPS,
  TASK_ASSIST_SUFFIX,
  initial,
  list,
  listed,
  nextId,
  unavailableFeedDetailReasons,
  type ClientHost,
} from "./client-state"
import type { CalEvent, Did, FeedItem, Inbound, Turn } from "./types"

function applyConnectionFrame(host: ClientHost, message: Extract<Inbound, { type: "connection" }>) {
  const { client, session } = host
  const s = client.state
  const hello = session.awaitingHello
  session.awaitingHello = false
  if (message.state === "online") {
    clearTimeout(session.connectionTimer)
    if (s.connection !== "online" || s.retryAt !== null) host.set({ connection: "online", retryAt: null })
    if (hello || s.connection !== "online") {
      client.loadHistory()
      client.loadMemory()
      host.cancelReads("load-feed")
      client.loadApps()
      client.loadDevices()
      client.refreshFeed()
      client.refreshSuggestions()
      client.scanStatus()
      client.refreshTasks()
      client.refreshCalendar()
      host.loadPhone()
      host.loadWhoop()
      client.send({ type: "weather.get" })
      client.loadDid()
    }
    return
  }
  const errors = { ...s.errors }
  for (const id of session.billingPending.keys()) {
    const target = session.pending.get(id)
    if (target) errors[target] = "Lost the connection to Remy's servers. Try again when it reconnects."
    session.pending.delete(id)
  }
  for (const [id, target] of session.pending) {
    if (!target.startsWith("errand-")) continue
    session.pending.delete(id)
    errors[target] = "Lost the connection to Remy's servers. Try again when it reconnects."
  }
  host.cancelReads("load-devices", "device-link", "hosted")
  host.release("hosted")
  client.phone.disconnected()
  client.whoop.disconnected()
  session.billingPending.clear()
  for (const [slug, attempt] of Object.entries(s.connectingApps)) {
    if (attempt.phase === "opening") errors[`connect-${slug}`] = "Remy lost its connection before the sign-in page opened. Try again once it's back."
  }
  host.cancelSignIns()
  session.dropBotsRead?.()
  host.cancelReads("load-history", "load-earlier", "load-memory", "load-apps", "load-feed", "load-tasks", "load-calendar", "load-suggestions", "load-did", "earlier-did")
  session.historyUpdates = undefined
  const failedLate = session.connectingLong && message.retry_at !== undefined
  const connection = s.paused ? "connecting" : message.state === "offline" || s.connection !== "connecting" || failedLate ? "offline" : "connecting"
  const stale = session.freshAt.apps === undefined ? s.stale : { ...s.stale, apps: session.freshAt.apps }
  clearTimeout(session.feedTimer)
  host.set({ connection, featuresCurrent: false, feedCurrent: false, loaded: { ...s.loaded, usage: false }, stale, hosted: null, updates: [], reading: [], retryAt: message.retry_at ?? null, errors, loadingHistory: false, ...(s.features.includes("billing.test") ? { billing: null, usage: null, planEvent: null } : {}) })
  if (s.connection === "online" && client.state.calendarGrid && !hello) client.browseCalendar(client.state.calendarGrid.from, client.state.calendarGrid.to, true)
  const year = client.state.calendarYear
  if (s.connection === "online" && year && !hello) host.year.open(year.from, year.to, true)
  if (hello) {
    client.refreshTasks()
    client.refreshCalendar()
  }
}

function applyHistoryFrame(host: ClientHost, message: Extract<Inbound, { type: "history" }>) {
  const { session } = host
  const s = host.client.state
  const target = session.pending.get(message.id)
  if ((target !== "load-history" && target !== "load-earlier") || !Array.isArray(message.turns)) return
  session.pending.delete(message.id)
  const first = target === "load-history"
  const page = message.turns.filter((turn) => !session.deletedTurns.has(turn.id))
  const known = new Set(page.map((turn) => turn.id))
  const oldest = message.more && page.length ? Math.min(...page.map((turn) => turn.at)) : -Infinity
  const rest = s.turns.filter((turn) => !known.has(turn.id) && (!first || turn.conversation === "mac" || turn.conversation.startsWith("mac-local-") || (session.historyUpdates?.has(turn.id) && turn.at >= oldest)))
  if (first) session.historyUpdates = undefined
  const turns = first || rest.some((turn) => turn.conversation.startsWith("mac-local-")) ? [...page, ...rest].sort((a, b) => a.at - b.at) : [...page, ...rest]
  host.set({ turns, moreHistory: message.more, loadingHistory: false, loaded: { ...s.loaded, history: true } })
}

function applyTurnFrame(host: ClientHost, message: Extract<Inbound, { type: "turn" }>) {
  const { session } = host
  const s = host.client.state
  if (!message.turn || session.deletedTurns.has(message.turn.id)) return
  session.historyUpdates?.add(message.turn.id)
  const known = s.turns.some((turn) => turn.id === message.turn.id)
  const kept = (turn: Turn) => turn.conversation === "mac" || turn.conversation.startsWith("mac-local-")
  const newer = kept(message.turn) ? -1 : s.turns.findIndex((turn) => !kept(turn) && turn.at > message.turn.at)
  if (!known && s.moreHistory && newer >= 0 && !s.turns.slice(0, newer).some((turn) => !kept(turn))) return
  const place = newer < 0 ? s.turns.length : newer
  const said = message.turn.markdown ?? message.turn.text
  const written = message.turn.who === "remy" ? s.runs.find((run) => run.partial && said.startsWith(run.partial.trim().slice(0, 40))) : undefined
  host.set({
    turns: known ? s.turns.map((turn) => turn.id === message.turn.id ? message.turn : turn) : [...s.turns.slice(0, place), message.turn, ...s.turns.slice(place)],
    ...(written && { runs: s.runs.map((run) => run === written ? { ...run, partial: undefined } : run) }),
  })
}

function applyMemoryFrame(host: ClientHost, message: Extract<Inbound, { type: "memory" }>) {
  const { client, session } = host
  const s = client.state
  const pending = message.id ? session.pending.delete(message.id) : false
  if (message.id?.startsWith("memory-load-") && !pending) return
  if (message.id?.startsWith("memory-search-")) {
    if (!pending || message.id !== session.search?.id) return
    return host.set({ memorySearch: { query: session.search.query, facts: list(message.facts, []) } })
  }
  const changed = typeof message.forgotten === "number" || Boolean(message.remembered)
  const query = changed ? session.search?.query : undefined
  if (changed) {
    host.cancelReads("load-memory", "memory-search")
    session.search = undefined
  }
  host.set({ facts: list(message.facts, s.facts), learning: message.learning ?? s.learning, loaded: { ...s.loaded, memory: s.loaded.memory || Array.isArray(message.facts) }, ...(changed ? { memorySearch: null } : {}) })
  if (query) client.searchMemory(query)
}

function applyRunFrame(host: ClientHost, message: Extract<Inbound, { type: "run" }>) {
  const s = host.client.state
  const { type: _type, ...source } = message
  const prior = s.runs.find((r) => r.id === source.id)
  const named = source.step && stepWords(source.step)
  const step = prior?.partial && !prior.step && named === prior.steps?.at(-1) ? undefined : named
  const steps = [...(prior?.steps ?? []), ...(step && prior?.step && prior.step !== step ? [prior.step] : [])].slice(-RUN_STEPS)
  const run = host.withReviewReceipt({ ...source, step, ...(steps.length && { steps }), ...(source.state === "running" && prior?.partial && { partial: prior.partial }) })
  const exists = prior !== undefined
  host.set({ runs: exists ? s.runs.map((r) => (r.id === run.id ? run : r)) : [run, ...s.runs] })
}

function applyRunReviewedFrame(host: ClientHost, message: Extract<Inbound, { type: "run.reviewed" }>) {
  const { client, session } = host
  const s = client.state
  if (session.reviewRequests.get(message.id) !== message.run) return
  session.reviewRequests.delete(message.id)
  if (message.undone.length && !message.remaining.length) return client.finishReview(message.run)
  const prior = session.reviewReceipts.get(message.run)?.remaining
  const remaining = message.remaining.length ? new Set(message.remaining.filter((id) => !prior || prior.has(id))) : prior
  session.reviewReceipts.set(message.run, { remaining, retryable: message.retryable })
  const error = !message.remaining.length ? "Remy can't confirm an undo for this run."
    : message.retryable ? "Some changes couldn't be undone. Try again." : "Remy can't undo the remaining changes."
  host.set({
    runs: s.runs.map((run) => run.id === message.run ? host.withReviewReceipt(run) : run),
    errors: { ...s.errors, [`review-${message.run}`]: error },
  })
}

function applyDidFrame(host: ClientHost, message: Extract<Inbound, { type: "did" }>) {
  const { session } = host
  const { did } = host.client.state
  const target = message.id && session.pending.get(message.id)
  if (message.id) session.pending.delete(message.id)
  const items = list(message.items, [])
  const fresh = new Set([...items.map(({ id }) => id), ...message.gone ?? []])
  const kept = (did?.items ?? []).filter(({ id }) => !fresh.has(id))
  const byTime = (rows: Did[]) => rows.sort((a, b) => b.at - a.at)
  if (!message.id) {
    const from = did?.more ? did.items.at(-1)?.at ?? Infinity : 0
    return did ? host.set({ did: { ...did, items: byTime([...items.filter(({ at }) => at >= from), ...kept]) } }) : undefined
  }
  if (target === "earlier-did") return host.set({ did: { items: byTime([...kept, ...items]), more: message.more === true } })
  if (target === "load-did") host.set({ did: { items: byTime(items), more: message.more === true } })
}

function applyTasksFrame(host: ClientHost, message: Extract<Inbound, { type: "tasks" }>) {
  const { session } = host
  const s = host.client.state
  const target = message.id ? session.pending.get(message.id) : undefined
  const confirmed = message.part !== "mac" && Array.isArray(message.tasks)
  if (message.id && ((target !== "load-tasks" && target !== "tasks-add") || confirmed)) session.pending.delete(message.id)
  const was = session.taskParts[message.part ?? "brain"]
  session.taskParts[message.part ?? "brain"] = { lists: list(message.lists, was?.lists ?? []), tasks: list(message.tasks, was?.tasks ?? []) }
  const parts = [session.taskParts.mac, session.taskParts.brain].filter((p) => p !== undefined)
  const tasks = parts.flatMap((p) => p.tasks)
  const current = new Map(tasks.map((task) => [task.id, task]))
  const changed = (s.tasks?.tasks ?? []).filter((before) => {
    const after = current.get(before.id)
    return !after || before.title !== after.title || before.notes !== after.notes || before.due !== after.due ||
      Boolean(before.due_all_day) !== Boolean(after.due_all_day) || Boolean(before.done) !== Boolean(after.done)
  })
  const retired = changed.length ? { errands: { ...s.errands }, errors: { ...s.errors }, writing: { ...s.writing }, sent: { ...s.sent } } : undefined
  if (retired) {
    const lookups = new Map(changed.map(({ id }) => [`errand-${id}`, id]))
    const targets = changed.flatMap(({ id }) => {
      delete retired.errands[id]
      delete retired.writing[`task-help-${id}`]
      delete retired.sent[`task-help-${id}`]
      return [`errand-${id}`, `task-help-${id}`]
    })
    for (const [id, target] of session.pending) {
      const task = lookups.get(target)
      if (task) host.client.cancelTaskErrand(id, task)
    }
    for (const target of targets) delete retired.errors[target]
    host.cancelReads(...targets)
  }
  host.set({
    tasks: { lists: parts.flatMap((p) => p.lists), tasks },
    ...retired,
    loaded: { ...s.loaded, tasks: s.loaded.tasks || confirmed },
    ...(confirmed && target === "tasks-add" ? { sent: { ...(retired?.sent ?? s.sent), "tasks-add": Date.now() } } : {}),
  })
  if (confirmed && message.id) host.settleLateAdd(message.id)
}

function applyCalendarFrame(host: ClientHost, message: Extract<Inbound, { type: "calendar" }>) {
  const { client, session } = host
  const s = client.state
  if (s.calendar && (message.from !== s.calendar.from || message.to !== s.calendar.to)) return
  if (message.part !== "mac" && Array.isArray(message.events) && Array.isArray(message.calendars)) applySourceChecks(host, "calendar", message.checks)
  const target = message.id ? session.pending.get(message.id) : undefined
  const valid = Array.isArray(message.events) && Array.isArray(message.calendars)
  const confirmed = message.part !== "mac" && valid
  const read = session.todayRead
  const checked = valid && read?.take(message) === true
  if (message.id && (target !== "load-calendar" || checked)) session.pending.delete(message.id)
  const was = session.calParts[message.part ?? "brain"]
  session.calParts[message.part ?? "brain"] = { calendars: list(message.calendars, was?.calendars ?? []), events: list(message.events, was?.events ?? []) }
  const parts = [session.calParts.mac, session.calParts.brain].filter((p) => p !== undefined)
  const merged = { calendars: parts.flatMap((p) => p.calendars), events: parts.flatMap((p) => p.events) }
  const reload = checked && read?.outdates(s.calendarGrid, { from: message.from, to: message.to, ...merged }) ? s.calendarGrid : null
  host.set({ calendar: { from: message.from, to: message.to, ...merged, ...read?.says(s.calendar, merged, checked, !!reload), loading: !confirmed && (s.calendar?.loading ?? true) } })
  if (valid) client.grid.lend(message.part ?? "brain", message)
  if (reload) client.browseCalendar(reload.from, reload.to, true)
  else if (checked && read?.quiet) client.grid.again()
}

function applyFeedDetailFrame(host: ClientHost, message: Extract<Inbound, { type: "feed.detail" }>) {
  const { session } = host
  const s = host.client.state
  if (!message.id || !message.item || session.pending.get(message.id) !== FEED_DETAIL_PREFIX + message.item.id) return
  session.pending.delete(message.id)
  session.feedDetailPreviews.delete(message.id)
  const read = <T extends FeedItem>(f: T): T => f.id !== message.item.id ? f : { ...f, ...(f.saved_reply && { draft: undefined, saved_reply: undefined }), ...message.item }
  const { id, seen, thread = [] } = message.item
  const card = [s.feed, s.mail ?? [], s.foundMail].flat().find((item) => item.id === id)
  const since = card?.app === "gmail" ? thread.filter((one) => !one.from.you && one.at > (card.sent_at ?? card.at)) : []
  host.set({
    feed: s.feed.map(read), mail: s.mail && s.mail.map(read), foundMail: s.foundMail.map(read),
    ...(seen && { newerMail: { ...s.newerMail, [id]: addNewer(s.newerMail[id], { seen, messages: since }) } }),
  })
}

function applyFeedFrame(host: ClientHost, message: Extract<Inbound, { type: "feed" }>) {
  const { client, session } = host
  const s = client.state
  const requested = message.id && session.pending.get(message.id) === "load-feed"
  if (Array.isArray(message.items)) host.noteMailboxes([...message.items, ...message.mail ?? []])
  if (Array.isArray(message.items) && (requested || message.contacts)) client.contacts.update(message.contacts, message.names, [...list(message.reading, []), ...list(message.partial, [])])
  if (message.updates_reset) {
    host.holdMailUpdates()
    return host.set({ updates: [] })
  }
  const current = message.id ? (session.pending.delete(message.id) || session.writes.has(message.id)) && !session.priorUpdateRequests.has(message.id)
    : message.updates_for === session.updateInventory || !message.updates
  const allowed = current && !message.updates_discarded && !session.updatesBlocked && s.connection === "online"
  const receiptOnly = !message.items && !message.updates && (message.sent || message.failed || message.accepted)
  const updates = allowed && !receiptOnly ? list(message.updates, []) : s.updates
  if (!message.items && message.updates) {
    if (!allowed) return
    const retired = new Set(message.no_reply)
    const feed = retired.size ? s.feed.filter((item) => item.app !== "gmail" || item.kind !== "reply" || !retired.has(item.id)) : s.feed
    return host.set({ updates, feed })
  }
  const reading = list(message.reading, message.items ? [] : s.reading)
  const partial = list(message.partial, message.items ? [] : s.partial).filter((slug) => !reading.includes(slug))
  if (Array.isArray(message.items)) {
    applySourceChecks(host, "feed", message.checks, partial, reading)
    followFeedReading(host, reading, partial)
    if (requested && client.state.checks.some(c => c.channel === "feed" && c.status === "unchecked" && c.last_success !== undefined)) client.loadApps()
    host.scanAgain(message.checks)
  }
  const replyEdits = { ...s.replyEdits }
  const replyBases = { ...s.replyBases }
  let newerMail = { ...s.newerMail }
  for (const id of message.sent ?? []) {
    session.sentReplies.add(id)
    session.unsureReplies.delete(id)
    delete replyEdits[id]
    delete replyBases[id]
    delete newerMail[id]
  }
  for (const failure of message.failed ?? []) {
    if (failure.maybe_sent && !session.sentReplies.has(failure.item)) session.unsureReplies.add(failure.item)
    if (!failure.newer) continue
    const item = [s.feed, s.mail ?? [], s.foundMail].flat().find((row) => row.id === failure.item)
    if (item && replyEdits[item.id] === undefined) {
      const { text, base } = replyOf(item, s)
      replyEdits[item.id] = text
      replyBases[item.id] = base
    }
    newerMail[failure.item] = addNewer(newerMail[failure.item], failure.newer)
  }
  const acted = message.id && session.feedActs.get(message.id)
  if (message.id) session.feedActs.delete(message.id)
  const detail = shownDetail()
  const kept = <T extends FeedItem>(before: T[], after: T[]) => {
    const found = keepAnswering(before, after, newerMail, (item) => item.id !== acted && !session.sentReplies.has(item.id) && client.contacts.mailVisible(item.id)
      && (Boolean(replyEdits[item.id]?.trim()) || (detail?.kind === "feed" && detail.id === item.id)))
    newerMail = found.newerMail
    return found.items
  }
  const feed = host.feedWithReceipts(kept(s.feed, list(message.items, s.feed).filter(item => item.id !== message.accepted && client.contacts.mailVisible(item.id))))
  const mail = message.mail ? kept(s.mail ?? [], message.mail.filter(row => client.contacts.mailVisible(row.id))) : s.mail
  const unavailableFeedDetails = { ...s.unavailableFeedDetails }
  if (Array.isArray(message.items)) {
    for (const { id, at } of feed) {
      const unavailable = unavailableFeedDetails[id]
      if (unavailable?.reason === "outdated" && unavailable.item.at === at && s.feed.some((item) => item.id === id)) continue
      delete unavailableFeedDetails[id]
    }
  }
  host.set({
    feed,
    ...(message.accepted && { suggestions: s.suggestions.filter(({ id }) => id !== "calendar.rsvp:" + message.accepted && id !== "calendar.connect:" + message.accepted) }),
    mail,
    mailMore: message.mail ? message.mail_more === true : s.mailMore,
    updates,
    ...host.waiting(message.waitingOn, message.botRevision),
    unavailableFeedDetails,
    replyEdits,
    replyBases,
    newerMail,
    partial,
    reading,
    feedCurrent: s.connection === "online" && (s.feedCurrent || Array.isArray(message.items)),
    loaded: { ...s.loaded, feed: s.loaded.feed || Array.isArray(message.items) },
  })
}

function applySettingsFrame(host: ClientHost, message: Extract<Inbound, { type: "settings" }>) {
  const { client, session } = host
  const s = client.state
  const settings = message.settings
  const changed = s.settings && (s.settings.epoch !== settings.epoch || s.settings.account_key !== settings.account_key
    || (!settings.account_key && s.settings.account?.home && s.settings.account.home !== settings.account?.home))
  if (changed) host.holdMailUpdates()
  if (s.settings && (s.settings.epoch !== message.settings.epoch || s.settings.account_key !== message.settings.account_key)) {
    clearConnectionTracking(host)
    if (s.connection === "online" && (message.settings.account_key || message.settings.account?.home)) client.loadApps()
  }
  const tv = message.settings.tv
  const change = session.tvChange
  if (change && tv && (change.value === "forget" ? !tv.tv : tv.on === change.value)) {
    session.pending.delete(change.id)
    session.tvChange = undefined
    host.release("tv-control")
    client.clearError("tv-control")
  }
  const { tv: previous, ...others } = s.deviceStates
  const reset = previous && (!tv?.on || tv.tv?.host !== s.settings?.tv?.tv?.host || tv.revision !== s.settings?.tv?.revision)
  client.contacts.permission(settings.contacts_access)
  const appOnly = s.appOnly || settings.appOnly === true
  host.set({ settings, appOnly, voice: appOnly && (!s.appOnly || (s.settings?.talk && !settings.talk)) ? initial.voice : s.voice, ...(reset ? { deviceStates: others } : {}), ...(changed ? { updates: [] } : {}) })
}

function applyAppsFrame(host: ClientHost, message: Extract<Inbound, { type: "apps" }>) {
  const { client, session } = host
  const s = client.state
  const loadReply = message.id && session.pending.get(message.id) === "load-apps"
  const current = loadReply && !!message.id && !session.priorUpdateRequests.has(message.id)
  const relevant = !message.id || loadReply || message.id === session.gmailUnlink
  const recovering = session.updatesBlocked
  if (message.id) session.pending.delete(message.id)
  if (message.id === session.gmailUnlink) session.gmailUnlink = undefined
  if (relevant && Array.isArray(message.apps)) {
    if (!message.apps.some((a) => a.slug === "gmail" && a.status === "connected")) host.holdMailUpdates()
    else if (current && !session.gmailUnlink) {
      session.updateInventory = message.id
      session.updatesBlocked = false
    } else if ((!message.id || loadReply) && !session.updateInventory && !session.gmailUnlink && !session.appRemovals.size && s.connection === "online" && (recovering || s.settings?.account_key !== "")
      && ![...session.pending].some(([id, target]) => target === "load-apps" && !session.priorUpdateRequests.has(id))) client.loadApps()
  }
  if (session.updatesBlocked) host.set({ updates: [] })
  if (listed(message)) applyInventory(host, message, recovering && !session.updatesBlocked)
  if (s.scan) client.scanStatus()
}

function applyBillingOrUsageFrame(
  host: ClientHost,
  message: Extract<Inbound, { type: "usage" | "billing.url" | "usage.notice" | "usage.paused" }>,
) {
  const { client, session } = host
  const s = client.state
  if (message.type === "usage") {
    if (message.id) session.pending.delete(message.id)
    if (message.billing && s.billing && message.billing.revision < s.billing.revision) return
    const billing = message.billing === undefined ? s.billing : message.billing
    if (s.features.includes("billing.test") && message.billing === undefined && message.usage && message.usage.plan !== s.usage?.plan) return
    const usage = message.usage ? { ...message.usage, live: message.live ?? message.usage.live } : null
    return host.set({ usage, billing, loaded: { ...s.loaded, usage: true }, ...(!usage || usage.plan !== s.usage?.plan || billing?.state !== s.billing?.state ? { planEvent: null } : {}) })
  }
  if (message.type === "billing.url") {
    const target = session.pending.get(message.id)
    const action = session.billingPending.get(message.id)
    if (!target || !action) return
    session.pending.delete(message.id)
    session.billingPending.delete(message.id)
    if (!s.features.includes("billing.test") || (action === "site" && !s.features.includes("billing.site")) ||
        action !== message.action || !billingUrl(action, message.url)) {
      return host.set({ errors: { ...s.errors, [target]: "Couldn't open test billing. Try again." } })
    }
    client.send({ type: "open", target: message.url })
    return host.set({ sent: { ...s.sent, [target]: Date.now() } })
  }
  if (!message.usage) {
    if (!message.spending) return
    const { percent, limit } = message.spending
    const cap = `${message.resets_at}:${limit}`
    const key = `${cap}:${percent < 100 ? "near" : "reached"}`
    if (session.spendingSeen === key || session.spendingSeen === `${cap}:reached` || (s.planEvent?.kind === "spending" && s.planEvent.key === key && s.planEvent.percent === percent)) return
    return host.set({ planEvent: { kind: "spending", percent, key, resets_at: message.resets_at, at: Date.now() } })
  }
  if (s.features.includes("billing.test") && (s.billing?.state === "past_due" || message.usage.plan !== s.usage?.plan)) return
  const kind = message.type === "usage.paused" ? "paused" : "notice"
  const repeat = kind === "paused" && s.planEvent?.kind === "paused" && s.planEvent.resets_at === message.resets_at
  host.set({ usage: { ...message.usage, live: message.live ?? message.usage.live }, planEvent: repeat ? s.planEvent : { kind, resets_at: message.resets_at, at: Date.now() } })
  client.loadUsage()
}

function applyErrorFrame(host: ClientHost, message: Extract<Inbound, { type: "error" }>) {
  const { client, session } = host
  const s = client.state
  if (message.id) {
    host.retireGmailUnlink(message.id)
    session.appRemovals.delete(message.id)
  }
  if (message.id?.startsWith(FEED_CHECK_PREFIX)) return ++session.missedChecks < 2 ? undefined : host.fail("load-feed", message.error || "Couldn't check connected apps. Try again.")
  if (message.id?.startsWith(FEED_DETAIL_PREFIX) && !session.pending.has(message.id)) return
  if ((message.id?.startsWith(MAIL_SEARCH_PREFIX) || message.id?.startsWith(EVENT_SEARCH_PREFIX)) && !session.pending.has(message.id)) return
  if (message.id?.startsWith("core-") || message.id?.startsWith("write-") || ((message.id?.startsWith("memory-search-") || message.id?.startsWith("memory-load-")) && !session.pending.has(message.id))) return
  if (message.id?.startsWith("catalog-") && (message.id !== session.browsing || !session.pending.has(message.id))) return
  if (message.id?.endsWith(TASK_ASSIST_SUFFIX) && !session.pending.has(message.id)) return
  const target = session.pending.get(message.id) ?? "global"
  if (target === "tv" && message.error === "TV control is off on this Mac." && s.settings?.tv) {
    host.set({ settings: { ...s.settings, tv: { ...s.settings.tv, on: false } } })
  }
  const detailPreview = session.feedDetailPreviews.get(message.id)
  session.pending.delete(message.id)
  session.billingPending.delete(message.id)
  session.feedDetailPreviews.delete(message.id)
  if (target === "open") return void toast.error(message.error || "Couldn't open that.")
  if (target.startsWith("task-complete-")) return void toast.error(message.error || "Couldn't change that task.")
  const reason = detailPreview && unavailableFeedDetailReasons.get(message.error)
  if (detailPreview && reason) {
    const item = s.feed.find((row) => row.id === detailPreview.id) ?? detailPreview
    host.set({ unavailableFeedDetails: { ...s.unavailableFeedDetails, [item.id]: { item, reason } } })
    return client.refreshFeed()
  }
  if (target.startsWith("task-help-")) {
    const { [target.slice("task-help-".length)]: _stale, ...errands } = client.state.errands
    host.set({ errands })
    host.release(target)
  }
  if (target === "load-devices" && message.error === "unavailable") return host.fail(target, "Couldn't load your devices.")
  host.fail(target, message.error || "Remy's servers didn't say why that failed. Try again in a minute.", message.checks)
}

function applySimpleFrame(host: ClientHost, message: Inbound): boolean {
  const { client, session } = host
  const s = client.state
  switch (message.type) {
    case "snapshot.clear": return true
    case "home.key":
      if (typeof window !== "undefined" && isNative() && client.words.key && client.words.key !== message.key) host.forgetSaved()
      setHomeKey(message.key)
      if (message.key === client.words.key) return true
      client.words.keep(message.key)
      client.files.keep(message.key)
      client.mail.again()
      host.set({ ...host.typed(), featuresCurrent: s.featuresCurrent })
      return true
    case "contacts.mac":
    case "contacts.revoked":
      client.contacts.receive(message)
      return true
    case "voice":
      if (s.appOnly && !s.settings?.talk) host.set({ voice: message.state === "thinking" ? { ...initial.voice, state: "thinking" } : initial.voice })
      else host.set({ voice: { state: message.state, level: message.level ?? 0, partial: message.partial ?? "", ...(message.said && { said: message.said }) }, ...(message.error ? { errors: { ...s.errors, composer: message.error } } : {}) })
      return true
    case "confirm": {
      const { type: _type, ...confirm } = message
      host.set({ confirms: [...s.confirms.filter((c) => c.id !== confirm.id), confirm] })
      return true
    }
    case "confirm.cleared":
      session.pending.delete(message.id)
      host.set({ confirms: s.confirms.filter((c) => c.id !== message.id) })
      return true
    case "reply.partial":
      host.set({ runs: s.runs.map((run) => run.id === message.id && run.state === "running" ? { ...run, partial: message.text, step: undefined, ...(run.step && { steps: [...(run.steps ?? []), run.step].slice(-RUN_STEPS) }) } : run) })
      return true
    case "agenda":
      host.set({ agenda: list(message.items, s.agenda), loaded: { ...s.loaded, node: true } })
      return true
    case "activity":
      if (message.home !== undefined && message.home !== client.words.key) return true
      if (!("item" in message) && s.homeGeneration > 0 && !message.home) return true
      if ("item" in message) { if (message.item) host.set({ activity: [message.item, ...s.activity.filter((a) => a.id !== message.item.id)].sort((a, b) => b.at - a.at), loaded: { ...s.loaded, activity: true } }) }
      else host.set({ activity: list(message.items, s.activity), loaded: { ...s.loaded, activity: s.loaded.activity || Array.isArray(message.items) } })
      return true
    case "feed.mutes":
      host.set({ mutes: list(message.senders, s.mutes), taught: list(message.taught, s.taught).filter(({ box }) => client.contacts.mailVisible(box)) })
      return true
    case "calendar.prep": {
      const add = (events: CalEvent[]) => events.map((event) => Array.isArray(message.prep?.[event.id]) ? { ...event, prep: message.prep[event.id] } : event)
      if (session.calParts.brain) session.calParts.brain = { ...session.calParts.brain, events: add(session.calParts.brain.events) }
      if (s.calendar) host.set({ calendar: { ...s.calendar, events: add(s.calendar.events) } })
      return true
    }
    case "suggestion":
      if (message.suggestion && client.contacts.mailVisible(message.suggestion.id)) {
        host.set({ suggestions: [...s.suggestions.filter((x) => x.id !== message.suggestion.id), message.suggestion], suggestionsUsed: s.suggestionsUsed + (message.suggestion.kind === "brief" || s.suggestions.some((x) => x.id === message.suggestion.id) ? 0 : 1) })
      }
      return true
    case "suggestions":
      if (message.id) session.pending.delete(message.id)
      host.set({ suggestions: list(message.suggestions, s.suggestions).filter(row => client.contacts.mailVisible(row.id)), suggestionsUsed: message.used ?? 0 })
      return true
    case "features": {
      const scans = !s.features.includes("scan.connect")
      if (!Array.isArray(message.types)) return true
      host.set({ features: message.types, featuresCurrent: true, ...(!message.types.includes("hosted.settings") ? { hosted: null } : {}) })
      if (!s.features.includes(PHONE_FEATURE)) host.loadPhone()
      if (!s.features.includes(WHOOP_FEATURE)) host.loadWhoop()
      if (client.state.features.includes("billing.test")) client.loadUsage()
      if (scans) client.scanStatus()
      client.loadDid()
      return true
    }
    case "scan": {
      const { type: _, id, ...scan } = message
      if (id) session.pending.delete(id)
      if (id && id === session.scanAsk) session.scanAsk = undefined
      if (!s.scan || s.scan.scan === scan.scan || s.scan.started_at <= scan.started_at) host.set({ scan })
      return true
    }
    default: return false
  }
}

function applyAuxFrame(host: ClientHost, message: Inbound): boolean {
  const { client, session } = host
  const s = client.state
  switch (message.type) {
    case "feed.found":
      if (session.pending.get(message.id) !== "mail-search" || !s.mailSearch) return true
      session.pending.delete(message.id)
      host.noteMailboxes(message.items)
      host.set({ mailSearch: { query: s.mailSearch.query, rows: message.items.filter((row) => client.contacts.mailVisible(row.id)), ...(message.failed ? { failed: true } : {}) } })
      return true
    case "event.answered": client.invites.answered(message); return true
    case "calendar.found":
      if (session.pending.get(message.id) === "event-again") {
        session.pending.delete(message.id)
        client.invites.foundAgain(message.events)
        return true
      }
      if (session.pending.get(message.id) !== "event-search" || !s.eventSearch) return true
      session.pending.delete(message.id)
      host.set({ eventSearch: { query: s.eventSearch.query, rows: message.events, accounts: message.accounts, ...(message.failed ? { failed: true } : {}) }, ...(message.accounts ? { eventAccounts: message.accounts } : {}) })
      client.invites.readAgain()
      return true
    case "catchup": {
      if (message.id) session.pending.delete(message.id)
      const { type: _type, id: _id, suggestion, ...found } = message
      host.set({ catchups: { ...s.catchups, [suggestion]: found } })
      return true
    }
    case "travel": {
      const { type: _type, id, event, ...found } = message
      const asked = id ? session.travelAsked.get(id) : undefined
      if (id) session.travelAsked.delete(id)
      host.set({ travel: { ...s.travel, [event]: { ...found, ...asked, at: clock() } } })
      return true
    }
    case "errand": {
      const target = `errand-${message.task}`
      if (!message.id || session.pending.get(message.id) !== target) return true
      session.pending.delete(message.id)
      const { type: _type, id: _id, task, ...found } = message
      const { [target]: _cleared, ...errors } = s.errors
      host.set({ errors, errands: { ...s.errands, [task]: found } })
      return true
    }
    case "hosted.settings": {
      const { id, paused, revision, conflict } = message
      if (id && session.pending.get(id) !== "hosted") return true
      if (id) session.pending.delete(id)
      if (s.connection !== "online" || !s.features.includes("hosted.settings")) return true
      if (typeof paused !== "boolean" || !Number.isSafeInteger(revision) || revision < 0) {
        host.fail("hosted", "Couldn't check hosted AI.")
      } else if (!s.hosted || revision >= s.hosted.revision) {
        host.set({ hosted: { paused, revision } })
        if (conflict) host.fail("hosted", "Another device changed this setting.")
      }
      return true
    }
    case "suggestions.settings": {
      if (message.id) session.pending.delete(message.id)
      const { type: _type, id: _id, ...proactive } = message
      host.set({ proactive })
      return true
    }
    case "quick": host.set({ quick: list(message.items, s.quick) }); return true
    case "paused":
      if (s.paused && !message.paused && s.connection === "connecting") beginConnectionWait(host)
      host.set({ paused: message.paused, ...(message.paused && s.connection === "offline" ? { connection: "connecting" } : {}) })
      return true
    case "apps.catalog": {
      session.pending.delete(message.id)
      if (message.id !== session.browsing || !s.catalog) return true
      const { catalog: _cleared, ...errors } = s.errors
      host.set({ errors, catalog: { ...s.catalog, apps: [...s.catalog.apps, ...list(message.apps, [])], total: message.total, next: message.next, categories: message.categories ?? s.catalog.categories, loading: false } })
      return true
    }
    default: return false
  }
}

function applyDeviceAndAckFrame(host: ClientHost, message: Inbound): boolean {
  const { client, session } = host
  const s = client.state
  switch (message.type) {
    case "tv.found": host.set({ tv: { ...s.tv, found: list(message.tvs, s.tv.found), scanning: !message.done } }); return true
    case "tv.pairing": {
      const hostName = message.host || s.tv.pairing?.host || ""
      const was = s.tv.pairing?.host === hostName ? s.tv.pairing : null
      const found = s.tv.found.find((t) => t.host === hostName)
      host.set({ tv: { ...s.tv, pairing: { host: hostName, name: was?.name ?? found?.name, brand: message.brand ?? was?.brand ?? found?.brand, state: message.state, length: message.length, message: message.message } } })
      return true
    }
    case "bots":
      if (message.revision >= (s.bots?.revision ?? -1)) {
        const { bots, history, tracking, revision, waitingOn } = message
        host.set({ bots: { bots, history, tracking, revision }, ...host.waiting(waitingOn, revision) })
      }
      return true
    case "bots.changed":
      if (message.revision > (s.bots?.revision ?? -1)) {
        if (s.writing["bots-load"]) session.botsMissed = Math.max(session.botsMissed, message.revision)
        else void client.bots()
      }
      return true
    case "history.deleted":
      if (message.id) session.pending.delete(message.id)
      for (const id of list(message.turns, [])) session.deletedTurns.add(id)
      host.set({ turns: s.turns.filter((turn) => !session.deletedTurns.has(turn.id)) })
      return true
    case "device.state":
      host.set({ deviceStates: { ...s.deviceStates, ...Object.fromEntries(message.states.map((x) => [x.device_id, x])) } })
      return true
    case "devices":
      if (message.id) session.pending.delete(message.id)
      if (!Array.isArray(message.devices)) { host.fail("load-devices", "Couldn't read your devices."); return true }
      host.cancelReads("load-devices")
      client.clearError("load-devices")
      host.set({ devices: message.devices })
      return true
    case "devices.link":
      session.pending.delete(message.id)
      if (message.id === session.linking) {
        host.set({ deviceCode: message.code && message.url?.startsWith("https://") ? { code: message.code, url: message.url, expires_at: message.expires_at ?? Date.now() + 600_000 } : { error: message.error ?? "unavailable" } })
      }
      return true
    case "apps.connect": {
      session.pending.delete(message.id)
      const slug = host.attemptFor(message.id)
      if (!slug || s.connection !== "online") return true
      if (!message.url?.startsWith("https://") || message.error) {
        updateConnectAttempt(host, slug)
        host.set({ link: { name: message.name, error: message.error ?? "unavailable", at: Date.now() } })
        return true
      }
      const id = nextId()
      updateConnectAttempt(host, slug, { ...s.connectingApps[slug], phase: "browser", id, key: message.connection_key, name: message.name })
      client.send({ type: "open", id, target: message.url }, `connect-${slug}`)
      session.refreshAttempt = 0
      scheduleConnectionCheck(host)
      host.set({ link: { name: message.name, url: message.url, at: Date.now() } })
      return true
    }
    case "place": {
      const { type: _type, ...place } = message
      host.set({ place, loaded: { ...s.loaded, place: true } })
      return true
    }
    case "weather": {
      const { type: _type, id, ...weather } = message
      if (id) session.pending.delete(id)
      cacheWeather(weather)
      host.set({ weather })
      return true
    }
    case "ok": {
      if (message.id === session.tvChange?.id) return true
      if (message.id && message.id === session.scanAsk) {
        session.scanAsk = undefined
        host.set({ scan: null })
        return true
      }
      if (message.id?.startsWith(FEED_CHECK_PREFIX)) {
        const missed = session.missedChecks
        session.missedChecks = 0
        if (missed >= 2) client.refreshFeed()
        return true
      }
      const target = session.pending.get(message.id)
      session.pending.delete(message.id)
      if (target) host.set({ sent: { ...s.sent, [target]: Date.now() } })
      if (target?.startsWith("task-help-")) host.release(target)
      return true
    }
    default: return false
  }
}

/** Dispatches a validated inbound bridge frame to its cohesive domain handler. */
export function applyInboundFrame(host: ClientHost, message: Inbound) {
  switch (message.type) {
    case "connection": return applyConnectionFrame(host, message)
    case "history": return applyHistoryFrame(host, message)
    case "turn": return applyTurnFrame(host, message)
    case "memory": return applyMemoryFrame(host, message)
    case "run": return applyRunFrame(host, message)
    case "run.reviewed": return applyRunReviewedFrame(host, message)
    case "did": return applyDidFrame(host, message)
    case "tasks": return applyTasksFrame(host, message)
    case "calendar": return applyCalendarFrame(host, message)
    case "feed.detail": return applyFeedDetailFrame(host, message)
    case "feed": return applyFeedFrame(host, message)
    case "settings": return applySettingsFrame(host, message)
    case "apps": return applyAppsFrame(host, message)
    case "usage":
    case "billing.url":
    case "usage.notice":
    case "usage.paused": return applyBillingOrUsageFrame(host, message)
    case "error": return applyErrorFrame(host, message)
    default:
      if (!applySimpleFrame(host, message) && !applyAuxFrame(host, message)) applyDeviceAndAckFrame(host, message)
  }
}
