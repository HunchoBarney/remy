import { added, readChecks, withoutRemoved } from "./connections"
import { freshParts } from "./snapshot"
import { watchCalendar } from "./client-lifecycle"
import { applyInboundFrame } from "./client-apply"
import { applyInventory, handleRemoveFailed, retireDisconnectedMail, verifyAccountRemoval } from "./client-connections"
import { LOST_MAIL, homeChanged, listed, wholeMacPart, type ClientHost, type AppList } from "./client-state"
import type { Said } from "./event-edits"
import type { CalEvent, Inbound } from "./types"

function legacyPartial(message: Extract<Inbound, { type: "calendar" }>) {
  return message.part !== "mac" && message.oldest_at === undefined && message.checks?.some(check => check.status === "partial")
}

function applyRemyRows(host: ClientHost, { from, to, events, calendars, incomplete }: Extract<Inbound, { type: "calendar" }>) {
  if (!Array.isArray(events) || !Array.isArray(calendars) || !(from < to) || incomplete?.includes("Remy")) return
  const own = calendars.find(c => c.id === "remy" && c.source === "remy")
  if (!own) return
  const { client, session } = host
  const { calendar, calendarGrid } = client.state
  const within = (e: CalEvent) => e.start < to && e.end > from
  const local = own.shown ? events.filter(e => e.calendar === "remy" && within(e)) : []
  const current = new Set(local.map(e => e.id))
  const correct: Said = (rows, days) => {
    const kept = rows.filter(e => e.calendar !== "remy" || (!within(e) && !current.has(e.id)))
    if (!days) {
      const seen = new Set(rows.filter(e => e.calendar === "remy").map(e => e.id))
      return kept.concat(local.filter(e => seen.has(e.id)) as typeof rows)
    }
    if (!days.calendars.some(c => c.id === "remy" && c.shown)) return kept
    return kept.concat(local.filter(e => e.start < days.to && e.end > days.from) as typeof rows)
  }
  const brain = session.calParts.brain
  if (calendar && brain) brain.events = correct(brain.events, calendar)
  client.grid.keep(correct)
  host.set({
    calendar: calendar && { ...calendar, events: correct(calendar.events, calendar) },
    calendarGrid: calendarGrid && { ...calendarGrid, events: correct(calendarGrid.events, calendarGrid) },
  })
}

function handleCalendarRouting(host: ClientHost, message: Extract<Inbound, { type: "calendar" }>, id: string | undefined, target: string | undefined): boolean {
  const { client, session } = host
  if (id?.startsWith("write-") && id.endsWith("-calendar") && !session.writes.has(id)) {
    if (client.state.connection === "online") client.refreshCalendar()
    return true
  }
  if (id?.startsWith("write-")) {
    session.writes.get(id)?.(message)
    return true
  }
  if (id?.startsWith("card-")) {
    session.writes.get(id)?.(message)
    client.refreshCalendar()
    return true
  }
  if (id && (target === "calendar-edit" || target === "calendar" || target?.startsWith("rsvp-"))) {
    const newerLocalRead = message.part === "mac" && session.macReads.calendar && session.macReads.calendar.order > (session.requested.get(id) ?? 0)
    session.pending.delete(id)
    session.requested.delete(id)
    if (newerLocalRead && !client.state.calendarGrid && !client.state.calendarYear) return true
    client.refreshCalendar()
    return true
  }
  if (!id && message.part === "mac") client.grid.fromMac(message)
  return false
}

function handleAppsRouting(host: ClientHost, message: AppList, id: string | undefined, target: string | undefined): boolean {
  const { client, session } = host
  if (id && target !== "load-apps") {
    const mutation = session.requested.get(id)
    session.appRemovals.delete(id)
    if (id === session.gmailUnlink) session.gmailUnlink = undefined
    session.requested.delete(id)
    if (session.pending.delete(id)) {
      host.release(target)
      if (mutation !== undefined && ![...session.pending].some(([key, kind]) =>
        kind === "load-apps" && (session.requested.get(key) ?? 0) > mutation)) client.loadApps()
    }
    if (client.state.scan) client.scanStatus()
    return true
  }
  for (const app of message.apps) if (app.status === "connected" && !app.accounts) host.cancelSignIns(app.slug)
  const linked = message.apps.some((app) => app.slug === "gmail" && app.status === "connected")
  if (!id && !linked) {
    if (!session.updatesBlocked) {
      host.holdMailUpdates()
      for (const [key, kind] of session.pending) if (kind === "load-apps") session.priorUpdateRequests.delete(key)
      host.set({ updates: [] })
    }
    if (message.apps.some(a => client.state.connectingApps[a.slug] && added(a, client.state.apps.find(prev => prev.slug === a.slug)) !== undefined)) {
      const present = new Set(message.apps.map(a => a.slug))
      applyInventory(host, { ...message, apps: [...client.state.apps.filter(a => !present.has(a.slug)), ...message.apps] })
      client.loadApps()
    } else if (![...session.pending].some(([key, kind]) => kind === "load-apps" && !session.priorUpdateRequests.has(key))) client.loadApps()
    else if (session.freshAt.apps !== undefined) host.set({ stale: { ...client.state.stale, apps: session.freshAt.apps } })
    return true
  }
  return false
}

function handleRejectedReplacement(host: ClientHost, message: Inbound, id: string | undefined, load: string | undefined, target: string | undefined): Inbound | null {
  const { client, session } = host
  if (id && !load && session.requested.has(id) && client.state.connection === "online") {
    switch (message.type) {
      case "feed": if (!message.sent && !message.failed) client.refreshFeed(true); break
      case "tasks": client.refreshTasks(); break
      case "calendar": client.refreshCalendar(); break
      case "apps": client.loadApps(); break
      case "suggestions": client.refreshSuggestions(); break
    }
  }
  if (message.type === "feed") return { type: "feed", id, sent: message.sent, failed: message.failed }
  if (id && session.pending.delete(id)) {
    session.requested.delete(id)
    host.release(target)
    if (target === "tasks-add") host.set({ sent: { ...client.state.sent, [target]: Date.now() } })
  } else if (id && message.type === "tasks") host.settleLateAdd(id)
  if (id) session.writes.get(id)?.(message)
  if (message.type === "apps" && client.state.scan) client.scanStatus()
  return null
}

function finishInboundFrame(host: ClientHost, message: Inbound, id: string | undefined, target: string | undefined, refresh: boolean) {
  const { client, session } = host
  if (message.type === "error" && id) host.retireAttempt(id)
  markFresh(host, message)
  if (message.type === "calendar" && (wholeMacPart(message, client.state.calendar) || freshParts(message, client.state.calendar).length)) {
    const now = Date.now()
    const checks = (message.checks ?? []).map(check => check.checked_at)
    const age = Math.max(0, message.age ?? 0)
    const oldest = message.oldest_at ?? (checks.length ? Math.max(...checks) : now) - age
    const checked = message.id && message.id === session.todayRead?.id
    const partialPush = !checked && legacyPartial(message)
    const prior = partialPush ? session.calendarAt.brain ?? 0 : Infinity
    session.calendarAt[message.part ?? "brain"] = Math.min(now - age, oldest, prior, ...checks)
    watchCalendar(host)
  }
  if (refresh) client.refreshCalendar(false, message.type === "calendar" && message.part !== "mac")
  if (session.refreshOnSignIn && message.type === "settings" && (message.settings.account_key || message.settings.account?.home)) {
    session.refreshOnSignIn = false
    client.refreshFeed()
    if (client.state.connection === "online") {
      client.loadHistory()
      client.loadMemory()
      client.loadApps()
      client.loadDevices()
      host.loadPhone()
      client.refreshCalendar()
      client.refreshTasks()
      client.refreshSuggestions()
      client.loadDid()
    }
  }
  if (message.type === "apps" && message.removed) host.save()
  if (id && !session.pending.has(id) && message.type !== "feed.mutes") {
    session.requested.delete(id)
    host.release(target)
  }
  if ("id" in message && message.id) session.writes.get(message.id)?.(message)
}

function markFresh(host: ClientHost, message: Inbound) {
  const { client, session } = host
  const parts = freshParts(message, client.state.calendar)
  const mac = wholeMacPart(message, client.state.calendar)
  if (mac && !client.state.macFresh[mac]) {
    host.set({ macFresh: { ...client.state.macFresh, [mac]: true } })
    if (session.waitingForMac.delete(mac)) parts.push(mac)
  }
  if (!parts.length) return
  const stale = { ...client.state.stale }
  for (const part of parts) {
    if ((part === "tasks" || part === "calendar") && stale[part] !== undefined && !client.state.macFresh[part] &&
        (part === "tasks" ? session.taskParts.mac?.tasks.length || session.taskParts.mac?.lists.length : session.calParts.mac?.events.length || session.calParts.mac?.calendars.length)) {
      session.waitingForMac.add(part)
      continue
    }
    session.freshAt[part] = Date.now()
    delete stale[part]
  }
  if (Object.keys(stale).length !== Object.keys(client.state.stale).length) host.set({ stale })
  if (parts.includes("feed")) session.onFreshFeed.splice(0).forEach((run) => run(true))
}

function shouldAcceptReplacement(
  host: ClientHost,
  message: Inbound,
  id: string | undefined,
  load: string | undefined,
  mac: "calendar" | "tasks" | undefined,
) {
  const { session } = host
  const kind = mac ? `mac-${mac}` : freshParts(message, host.client.state.calendar)[0]
  if (!kind || kind === "devices") return true
  const order = !id ? ++session.listOrder : mac && load ? session.macReads[mac]?.order : session.requested.get(id)
  if (order === undefined || order < (session.displayed.get(kind) ?? 0)) return false
  session.displayed.set(kind, order)
  if (mac) {
    if ((session.macReads[mac]?.order ?? 0) <= order) delete session.macReads[mac]
  } else if (!load) {
    for (const [other, target] of session.pending) {
      if (target !== `load-${kind}` || (session.requested.get(other) ?? 0) > order) continue
      session.pending.delete(other)
      session.requested.delete(other)
    }
  }
  return true
}

export function routeInboundFrame(host: ClientHost, raw: Inbound) {
  const { client, session } = host
  if (client.mail.receive(raw) || client.phone.receive(raw) || client.whoop.receive(raw)) return
  if ("id" in raw && (raw.id?.startsWith("devices-list-") || raw.id?.startsWith("device-link-")) && !session.pending.has(raw.id)) return
  if (raw.type === "feed" && raw.checks?.some(check => check.status === "ok" && session.lost.has(check.key ?? "")) && ![...session.pending.values()].includes("load-apps")) client.loadApps()
  const gone = session.lost.size && LOST_MAIL.has(raw.type) ? new Set([...session.removed, ...session.lost]) : session.removed
  const filtered = withoutRemoved(raw, gone, raw.type.startsWith("calendar") && !client.state.apps.some(a => a.slug === "gmail" && a.status === "connected"))
  if (!filtered) return
  let message = filtered
  if (message.type === "tv.found" || message.type === "tv.pairing") {
    if (!session.tvAsk || message.id !== session.tvAsk) return
    session.pending.delete(message.id)
  }
  const id = "id" in message ? message.id : undefined
  if (id && session.retiredConfirms.has(id)) {
    if (message.type === "confirm") session.retiredConfirms.delete(id)
    else if (message.type === "error" || message.type === "confirm.cleared") { session.retiredConfirms.delete(id); return }
  }
  if (id?.startsWith("contacts-") && message.type !== "contacts.mac") return client.contacts.answer(message)
  if (message.type === "run" && session.retiredRuns.has(message.id)) return
  const replay = message.type === "run" && client.state.homeGeneration === 0
  const generation = id?.match(/^(?:(?:write|card)-)?home-(\d+)-ui-/)?.[1]
  if (!replay && generation && Number(generation) !== client.state.homeGeneration) return
  const target = id ? session.pending.get(id) : undefined
  client.edits.answered(message)
  if (message.type === "calendar" && !id && legacyPartial(message)) {
    applyRemyRows(host, message)
    if (client.state.connection === "online") client.refreshCalendar()
    return
  }
  if (message.type === "calendar" && !id?.startsWith("year-") && (!/^(?:grid|calendar-load)-/.test(id ?? "") || message.part === "mac" || session.pending.has(id!))) host.year.fold(message)
  if (id?.startsWith("grid-") || id?.startsWith("year-")) {
    if (id.startsWith("grid-")) client.grid.receive(message, id)
    else host.year.receive(message, id)
    if (!session.pending.has(id)) session.requested.delete(id)
    return
  }
  if (id?.startsWith("write-") && id.endsWith("-calendar") && !session.writes.has(id) && message.type === "ok") {
    if (client.state.connection === "online") client.refreshCalendar()
    return
  }
  if (message.type === "calendar" && handleCalendarRouting(host, message, id, target)) return
  const refresh = Boolean(message.type === "calendar" && !id && client.state.connection === "online" &&
    (client.state.calendarGrid || client.state.calendarYear || client.state.calendar?.checkedAt || (client.state.calendar && (message.from !== client.state.calendar.from || message.to !== client.state.calendar.to))))
  if (message.type === "snapshot.clear" || (message.type === "settings" && homeChanged(client.state.settings, message.settings))) host.forgetSaved()
  if (message.type === "apps") {
    if (!listed(message)) {
      const removed = message.removed
      if (removed) {
        retireDisconnectedMail(host, client.state.apps, undefined, removed)
        client.mail.removed(removed.slug, [...session.mailboxes].find(([, box]) => box.slug === removed.slug && box.mailKey === removed.mailKey)?.[0])
      }
      return
    }
    if (message.signin) host.signInEnded(message.signin)
    if (!verifyAccountRemoval(host, message)) return
  }
  const load = id?.match(/^(apps|feed|tasks|calendar|suggestions)-load-/)?.[1]
  const mac = wholeMacPart(message, client.state.calendar)
  if (load && (mac ? session.macReads[mac]?.id !== id : target !== `load-${load}`)) return
  if (message.type === "error" && session.removals.has(message.id)) return handleRemoveFailed(host, message.id, message.error)
  if (message.type === "error" && message.checks?.length && (target === "load-feed" || target === "load-calendar")) {
    host.set({ checks: readChecks(client.state, target === "load-feed" ? "feed" : "calendar", message.checks) })
  }
  if (message.type === "feed" && id && target !== "load-feed" && !session.feedWrites.delete(id)) return
  if (id?.includes("-apps-connect-") && !Object.values(client.state.connectingApps).some(a => a.id === id)) return
  if (message.type === "apps" && handleAppsRouting(host, message, id, target)) return
  if (!shouldAcceptReplacement(host, message, id, load, mac)) {
    const next = handleRejectedReplacement(host, message, id, load, target)
    if (!next) return
    message = next
  }
  applyInboundFrame(host, message)
  finishInboundFrame(host, message, id, target, refresh)
}
