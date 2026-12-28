import { toast } from "sonner"
import { CALENDAR_MAX_AGE_MS } from "./snapshot"
import { CONNECT_MS, FIRST_CONNECT_MS, SNOOZE_UNDO_MS, type ClientHost } from "./client-state"
import { followFeedReading } from "./client-connections"
import type { SourceCheck } from "./types"

export function applyTargetFailure(host: ClientHost, target: string, error: string, checks?: SourceCheck[]) {
  const { client, session } = host
  if (target === "load-grid") client.grid.stopped()
  const s = client.state
  if (target === "mail-search") return host.set({ mailSearch: s.mailSearch && { query: s.mailSearch.query, rows: [], failed: true } })
  if (target === "event-search") {
    host.set({ eventSearch: s.eventSearch && { query: s.eventSearch.query, rows: [], failed: true } })
    return client.invites.readAgain()
  }
  if (target === "event-again") return client.invites.clear()
  if (target === "load-calendar" && session.todayRead?.quiet) return client.grid.again()
  if (target === "load-grid" && session.todayRead) session.todayRead.gap = ""
  if (target === "load-year") host.year.stopped()
  if (target === "load-history") session.historyUpdates = undefined
  if (target === "tv") host.clearTvRequest()
  const feedCheckFailure = target === "load-feed" ? {
    results: s.checks.filter(check => check.channel === "feed" && checks?.some(source =>
      source.slug === check.slug && source.key === check.key && source.status === check.status && source.checked_at === check.checked_at)),
    attempts: s.connectingApps,
  } : undefined
  if (feedCheckFailure) followFeedReading(host, [], ["feed"])
  host.set({
    errors: { ...s.errors, [target]: error },
    ...(feedCheckFailure && { feedCheckFailure }),
    ...(target === "load-earlier" ? { loadingHistory: false } : {}),
    ...(target === "catalog" && s.catalog ? { catalog: { ...s.catalog, loading: false } } : {}),
    ...(target === "tv" ? { tv: { ...s.tv, scanning: false, pairing: null } } : {}),
  })
}

function unsnoozeFeedItem(host: ClientHost, item: string) {
  const { client } = host
  if (!(item in client.state.snoozed)) return
  const { [item]: _, ...snoozed } = client.state.snoozed
  host.set({ snoozed })
}

export function dropActiveSnoozes(host: ClientHost) {
  const { session } = host
  const held = [...session.snoozes.values()]
  session.snoozes.clear()
  for (const { timer, notice } of held) { clearTimeout(timer); toast.dismiss(notice) }
}

export function snoozeFeedItem(host: ClientHost, item: string, until: number, said: string): boolean {
  const { client, session } = host
  const target = `feed-${item}`
  if (session.snoozes.has(item) || client.state.writing[target]) return false
  if (host.heldForStale({ type: "feed.act", item, action: "snooze", until })) return false
  const generation = client.state.homeGeneration
  const settle = (send: boolean) => {
    const held = session.snoozes.get(item)
    if (!held) return
    session.snoozes.delete(item)
    clearTimeout(held.timer)
    toast.dismiss(held.notice)
    if (generation !== client.state.homeGeneration) return
    if (!send) return unsnoozeFeedItem(host, item)
    void client.write({ type: "feed.act", item, action: "snooze", until }, target, "feed").then(() => {
      if (generation === client.state.homeGeneration) unsnoozeFeedItem(host, item)
    })
  }
  const notice = toast(said, { duration: Infinity, action: { label: "Undo", onClick: () => settle(false) }, onDismiss: () => settle(true) })
  const timer = setTimeout(() => settle(true), SNOOZE_UNDO_MS)
  session.snoozes.set(item, { timer, notice })
  host.set({ snoozed: { ...client.state.snoozed, [item]: until } })
  return true
}

export function watchCalendar(host: ClientHost) {
  const { client, session } = host
  clearTimeout(session.calendarTimer)
  const { calendar } = client.state
  if (!calendar) return
  const now = Date.now()
  const expired = (["mac", "brain"] as const).filter(part => {
    const at = session.calendarAt[part]
    return at !== undefined && (at > now || now - at >= CALENDAR_MAX_AGE_MS)
  })
  for (const part of expired) {
    delete session.calendarAt[part]
    delete session.calParts[part]
    client.grid.expireBorrowed(part)
  }
  const oldest = Math.min(session.calendarAt.mac ?? Infinity, session.calendarAt.brain ?? Infinity)
  const next = Math.min(oldest, client.grid.watchMoves(session.calendarAt, now, CALENDAR_MAX_AGE_MS))
  if (Number.isFinite(next)) session.calendarTimer = setTimeout(() => watchCalendar(host), next + CALENDAR_MAX_AGE_MS - now)
  if (!Number.isFinite(oldest)) delete session.freshAt.calendar
  else if (session.freshAt.calendar !== undefined) session.freshAt.calendar = oldest
  if (!expired.length) return

  const stale = { ...client.state.stale }, macFresh = { ...client.state.macFresh }
  if (expired.includes("mac")) delete macFresh.calendar
  if (expired.includes("brain")) session.waitingForMac.delete("calendar")
  if (expired.includes("mac") && session.waitingForMac.delete("calendar")) {
    delete stale.calendar
    session.freshAt.calendar = session.calendarAt.brain
  }
  const parts = [session.calParts.mac, session.calParts.brain].filter(p => p !== undefined)
  if (!parts.length || (expired.includes("brain") && macFresh.calendar)) delete stale.calendar
  host.set({
    stale, macFresh,
    calendar: parts.length ? { ...calendar, calendars: parts.flatMap(p => p.calendars), events: parts.flatMap(p => p.events) }
      : client.state.connection === "online" && session.todayRead ? { from: calendar.from, to: calendar.to, calendars: [], events: [], loading: false } : null,
  })
  host.save()
}

export function beginConnectionWait(host: ClientHost) {
  const { client, session } = host
  clearTimeout(session.connectionTimer)
  session.connectingLong = false
  const offline = () => { if (client.state.connection === "connecting" && !client.state.paused) host.set({ connection: "offline" }) }
  session.connectionTimer = setTimeout(() => {
    if (client.state.retryAt !== null) return offline()
    session.connectingLong = true
    session.connectionTimer = setTimeout(offline, FIRST_CONNECT_MS - CONNECT_MS)
  }, CONNECT_MS)
}
