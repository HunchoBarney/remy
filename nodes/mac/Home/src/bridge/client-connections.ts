import { active, added, belongsTo, cleanBrief, feedSources, readChecks, retainedApps, silentAccounts, withoutPrep, type Attempt, type Check, type Removal } from "./connections"
import { clearSnapshot } from "./snapshot"
import { ANSWER_MS, FEED_LATE_MS, FEED_RETRIES_MS, MAIL_APPS, type AppList, type ClientHost } from "./client-state"
import type { ConnectedApp, SourceCheck } from "./types"

export function clearConnectionTracking(host: ClientHost) {
  const { session } = host
  clearTimeout(session.connectTimer)
  session.inventoryScope = crypto.getRandomValues(new Uint32Array(4)).join("-")
  host.cancelReads("load-apps")
  for (const { id } of Object.values(host.client.state.connectingApps)) session.pending.delete(id)
  for (const id of session.removals.keys()) session.pending.delete(id)
  session.removals.clear()
  session.removed.clear()
  host.set({ connectingApps: {}, removing: [], checks: [], feedCheckFailure: undefined, hiddenNotices: [], link: null })
}

export function updateConnectAttempt(host: ClientHost, slug: string, next?: Attempt) {
  const { client } = host
  const { [slug]: old, ...connectingApps } = client.state.connectingApps
  if (old && old.id !== next?.id) host.session.pending.delete(old.id)
  if (next) connectingApps[slug] = next
  host.set({ connectingApps })
  if (next?.phase === "reading") {
    setTimeout(() => {
      if (client.state.connectingApps[slug] !== next || client.state.reading.includes(slug)) return
      const channel = slug === "googlecalendar" ? "calendar" : "feed"
      const matches = (c: Check) => c.slug === slug && c.key === next.key && c.channel === channel
      const last_success = client.state.checks.find(matches)?.last_success
      const checks = client.state.checks.filter(c => !matches(c))
      host.set({ checks: [...checks, { slug, key: next.key, channel, last_success, checked_at: Date.now(), status: "unchecked" }] })
      updateConnectAttempt(host, slug)
    }, ANSWER_MS)
  }
}

export function scheduleConnectionCheck(host: ClientHost) {
  const { client, session } = host
  clearTimeout(session.connectTimer)
  if (!Object.values(client.state.connectingApps).some(a => a.phase === "browser")) return
  const delay = [3, 5, 12, 25, 45, 90][session.refreshAttempt++]
  if (!delay) {
    for (const [slug, a] of Object.entries(client.state.connectingApps)) {
      if (a.phase === "browser") updateConnectAttempt(host, slug, { ...a, phase: "unverified" })
    }
    return
  }
  session.connectTimer = setTimeout(() => {
    client.checkConnections()
    scheduleConnectionCheck(host)
  }, delay * 1000)
}

export function followFeedReading(host: ClientHost, reading: string[], partial: string[]) {
  const { session } = host
  clearTimeout(session.feedTimer)
  if (!reading.length && !partial.length) session.feedRetry = 0
  else if (reading.length || session.feedRetry < FEED_RETRIES_MS.length) {
    session.feedTimer = setTimeout(() => host.client.refreshFeed(), reading.length ? FEED_LATE_MS : FEED_RETRIES_MS[session.feedRetry++])
  }
}

export function applySourceChecks(host: ClientHost, channel: Check["channel"], checks?: SourceCheck[], partial?: string[], reading?: string[]) {
  const { client } = host
  const updates = readChecks(client.state, channel, checks ?? [], partial, reading)
  host.set({ checks: updates, ...(channel === "feed" && { feedCheckFailure: undefined }) })
  client.clearError(`load-${channel}`)
  for (const [slug, attempt] of Object.entries(client.state.connectingApps)) {
    if (attempt.phase !== "reading" || (slug === "googlecalendar" ? "calendar" : "feed") !== channel) continue
    if (updates.some(c => c.channel === channel && c.slug === slug && (!c.key || c.key === attempt.key) &&
      (c.status !== "unchecked" || channel === "calendar" || !checks?.length))) updateConnectAttempt(host, slug)
  }
}

export function handleRemoveFailed(host: ClientHost, id: string, reason?: string, timedOut = false) {
  const { client, session } = host
  const request = session.removals.get(id)
  if (!request) return
  session.pending.delete(id)
  if (!timedOut) session.removals.delete(id)
  session.appRemovals.delete(id)
  if (id === session.gmailUnlink) session.gmailUnlink = undefined
  host.set({ removing: client.state.removing.filter(key => key !== request.key) })
  host.fail(`remove-${request.key}`, reason || "Removal not confirmed. Check the connection before trying again.")
  if (client.state.connection === "online") client.loadApps()
}

export function applyInventory(host: ClientHost, { apps }: AppList, recovering = false) {
  const { client, session } = host
  const before = client.state
  apps = retainedApps(apps, session.removed)
  host.noteMailboxes([...before.feed, ...before.mail ?? []])
  const accounts = apps.filter(app => MAIL_APPS.has(app.slug)).flatMap(app => app.accounts ?? [])
  const connected = new Set(accounts.filter(account => account.status === "connected").map(account => account.key))
  for (const { slug, accounts: prev } of before.apps) if (MAIL_APPS.has(slug)) for (const { key } of prev ?? []) session.known.set(key, slug)
  for (const [key, { slug }] of session.mailboxes) session.known.set(key, slug)
  const unlisted = [...session.known].filter(([, slug]) => apps.every(app => app.slug !== slug || app.accounts)).map(([key]) => key)
  session.lost.clear()
  for (const key of [...accounts.map(account => account.key), ...unlisted]) if (!connected.has(key)) session.lost.add(key)
  retireDisconnectedMail(host, before.apps, apps)
  let refresh = false
  for (const app of apps) {
    const attempt = before.connectingApps[app.slug]
    const fresh = added(app, before.apps.find(a => a.slug === app.slug))
    const verified = attempt && (attempt.phase === "browser" || attempt.phase === "unverified") &&
      (attempt.key ? active(app).includes(attempt.key) : attempt.startedEmpty && fresh !== undefined && !app.accounts)
    if (verified) {
      session.pending.delete(attempt.id)
      updateConnectAttempt(host, app.slug, feedSources.has(app.slug) ? { ...attempt, phase: "reading", key: attempt.key ?? (app.accounts ? fresh : undefined) } : undefined)
    }
    if ((verified || (before.loaded.apps && fresh !== undefined)) && feedSources.has(app.slug)) refresh = true
  }
  const stopped = new Set(apps.flatMap(app => app.accounts?.filter(a => a.status !== "connected").map(a => a.key) ?? []))
  const hidden = before.hiddenNotices.filter(k => !/^[a-f0-9]{64}$/.test(k) || stopped.has(k))
  if (hidden.length !== before.hiddenNotices.length) host.keepHidden(hidden)
  client.clearError("load-apps")
  const swapped = (slug: string) => {
    const [was, now] = [before.apps, apps].map(rows => active(rows.find(a => a.slug === slug)).join())
    return was !== "" && was !== now
  }
  const checks = client.state.checks.filter(c => c.key
    ? c.status !== "unchecked" || active(apps.find(a => a.slug === c.slug)).includes(c.key)
    : c.status !== "ok" || !swapped(c.slug))
  const next = { ...before, apps, checks }
  const missedFeed = !before.loaded.apps && before.feedCurrent && silentAccounts(next, "feed")
    .some(({ slug }) => !before.reading.includes(slug) && !before.partial.includes(slug))
  const missedCalendar = !before.loaded.apps && before.calendar?.checkedAt !== undefined && silentAccounts(next, "calendar").length > 0
  const readFeed = refresh || recovering || missedFeed
  host.set({ apps, checks, feedCurrent: before.feedCurrent && !readFeed, loaded: { ...client.state.loaded, apps: true } })
  if (client.state.connection !== "online") return
  if (readFeed) client.refreshFeed(true)
  if (refresh) client.refreshSuggestions()
  if (refresh || missedCalendar) client.refreshCalendar()
}

function purgeRemovedAccount(host: ClientHost, removal: Removal) {
  const { client, session } = host
  const { slug, key } = removal
  session.removed.add(key)
  if (client.state.connectingApps[slug]?.key === key) updateConnectAttempt(host, slug)
  const s = client.state
  const feed = s.feed.filter(item => !belongsTo(item, removal))
  const mail = s.mail && s.mail.filter(item => !belongsTo(item, removal))
  const foundMail = s.foundMail.filter(item => !belongsTo(item, removal))
  const suggestions = s.suggestions.filter(item => !belongsTo(item, removal)).map(item => cleanBrief(item, session.removed, slug))
  const ids = new Set(s.feed.filter(item => belongsTo(item, removal)).map(item => item.id))
  for (const [id, item] of session.feedDetailPreviews) {
    if (!belongsTo(item, removal)) continue
    session.pending.delete(id)
    session.feedDetailPreviews.delete(id)
  }
  for (const [id, detail] of Object.entries(s.unavailableFeedDetails)) if (belongsTo(detail.item, removal)) ids.add(id)
  const { brain: cal, mac } = session.calParts
  if (cal) {
    const gone = new Set(cal.calendars.filter(c => c.connection_key ? c.connection_key === key : c.source === slug).map(c => c.id))
    const events = cal.events.filter(e => !gone.has(e.calendar)).map(event => withoutPrep(event, slug))
    session.calParts.brain = { calendars: cal.calendars.filter(c => !gone.has(c.id)), events }
  }
  client.grid.remove(c => c.connection_key ? c.connection_key === key : c.source === slug, event => withoutPrep(event, slug))
  host.year.remove(c => c.connection_key ? c.connection_key === key : c.source === slug)
  const shownGrid = s.calendarGrid
  const gridGone = new Set((shownGrid?.calendars ?? []).filter(c => c.connection_key ? c.connection_key === key : c.source === slug).map(c => c.id))
  const { brain: tasks, mac: local } = session.taskParts
  if (tasks) {
    const gone = new Set(tasks.lists.filter(l => l.connection_key ? l.connection_key === key : l.source === slug).map(l => l.id))
    session.taskParts.brain = { lists: tasks.lists.filter(l => !gone.has(l.id)), tasks: tasks.tasks.filter(t => !gone.has(t.list)) }
  }
  const calendars = [mac, session.calParts.brain]
  const lists = [local, session.taskParts.brain]
  host.set({
    feed, mail, foundMail, mailSearch: null, suggestions,
    foundEvents: s.foundEvents.filter(event => event.connection_key !== key),
    eventSearch: s.eventSearch && { ...s.eventSearch, rows: s.eventSearch.rows?.filter(event => event.connection_key !== key) ?? null },
    checks: s.checks.filter(c => c.key ? c.key !== key : c.slug !== slug),
    partial: s.partial.filter(p => p !== slug),
    reading: s.reading.filter(p => p !== slug),
    replyEdits: Object.fromEntries(Object.entries(s.replyEdits).filter(([id]) => !ids.has(id))),
    newerMail: Object.fromEntries(Object.entries(s.newerMail).filter(([id]) => !ids.has(id))),
    unavailableFeedDetails: Object.fromEntries(Object.entries(s.unavailableFeedDetails).filter(([id]) => !ids.has(id))),
    catchups: Object.fromEntries(Object.entries(s.catchups).filter(([id]) => suggestions.some(item => item.id === id))),
    scan: (s.scan?.connection_key ? s.scan.connection_key === key : s.scan?.source === slug) ? null : s.scan,
    calendar: s.calendar && { ...s.calendar, calendars: calendars.flatMap(c => c?.calendars ?? []), events: calendars.flatMap(c => c?.events ?? []) },
    calendarGrid: shownGrid && {
      ...shownGrid, calendars: shownGrid.calendars.filter(c => !gridGone.has(c.id)),
      events: shownGrid.events.filter(e => !gridGone.has(e.calendar)).map(event => withoutPrep(event, slug)),
    },
    tasks: s.tasks && { lists: lists.flatMap(l => l?.lists ?? []), tasks: lists.flatMap(l => l?.tasks ?? []) },
  })
}

export function verifyAccountRemoval(host: ClientHost, message: AppList): boolean {
  const { client, session } = host
  const { id, removed, removals, apps } = message
  const request = id ? session.removals.get(id) : undefined
  if (id?.startsWith("apps-load-") && !id.startsWith(`apps-load-${session.inventoryScope}-`)) return false
  if (id?.startsWith("remove-") && !request) return false
  if (request && id && (!removed || removed.key !== request.key || removed.slug !== request.slug)) {
    handleRemoveFailed(host, id)
    return false
  }
  if (id && removed && !request) return false
  const receipts = removed ? [removed] : id?.startsWith("apps-load-") && Array.isArray(removals) ? removals : []
  if (receipts.length && (!Array.isArray(apps) || receipts.some(r => !r?.slug || !r.key ||
    apps.some(a => a.slug === r.slug && (!a.accounts || a.accounts.some(account => account.key === r.key)))))) {
    if (request && id) handleRemoveFailed(host, id)
    return false
  }
  const confirmed = receipts.filter(r => !session.removed.has(r.key))
  if (confirmed.length) {
    host.noteMailboxes([...client.state.feed, ...client.state.mail ?? []])
    for (const receipt of confirmed) {
      for (const [pending, removal] of session.removals) {
        if (receipt.key !== removal.key || receipt.slug !== removal.slug) continue
        session.removals.delete(pending)
        session.appRemovals.delete(pending)
        if (pending === session.gmailUnlink) session.gmailUnlink = undefined
        session.pending.delete(pending)
      }
      client.clearError(`remove-${receipt.key}`)
      if (receipt.slug === "gmail" || receipt.slug === "outlook") {
        const keep = [...session.mailboxes].flatMap(([key, box]) => box.slug === receipt.slug && !session.removed.has(key) &&
          apps!.some(app => app.slug === box.slug && app.accounts?.some(account => account.key === key)) ? [box.mailKey] : [])
        retireDisconnectedMail(host, client.state.apps, undefined, session.mailboxes.get(receipt.key) ?? { slug: receipt.slug, keep })
      }
      purgeRemovedAccount(host, receipt)
    }
    host.set({ apps: retainedApps(client.state.apps, session.removed), removing: client.state.removing.filter(key => !session.removed.has(key)) })
    clearSnapshot()
    host.save()
    if (client.state.connection === "online") {
      client.refreshFeed(true)
      client.refreshSuggestions()
      client.refreshCalendar()
      client.refreshTasks()
      if (request) client.loadApps()
    }
  }
  return !request && (!id?.startsWith("apps-load-") || session.pending.get(id) === "load-apps")
}

export function retireDisconnectedMail(
  host: ClientHost,
  previous: ConnectedApp[],
  next?: ConnectedApp[],
  removed?: { slug: string; mailKey?: string; keep?: string[] },
) {
  const { client, session } = host
  const s = client.state
  if (!next && !removed) return
  const unlinked = !next && removed && !removed.mailKey && !removed.keep
  if (unlinked) host.cancelReads("load-apps")
  client.contacts.inventory(previous, next, removed)
  const visible = (id: string) => client.contacts.mailVisible(id)
  const shown = (item: { id: string; connection_key?: string }) => visible(item.id) && !session.lost.has(item.connection_key ?? "")
  for (const [id, item] of session.feedDetailPreviews) {
    if (shown(item)) continue
    session.pending.delete(id)
    session.feedDetailPreviews.delete(id)
  }
  const feed = s.feed.filter(shown)
  const mail = s.mail && s.mail.filter(shown)
  const suggestions = s.suggestions.filter(shown).map(item => cleanBrief(item, session.lost))
  host.set({
    ...(unlinked ? { apps: s.apps.filter(app => app.slug !== removed.slug) } : {}),
    feed, mail, foundMail: s.foundMail.filter(shown), suggestions,
    ...(s.mailSearch?.rows ? { mailSearch: { ...s.mailSearch, rows: s.mailSearch.rows.filter(shown) } } : {}),
    waitingOn: s.waitingOn?.filter(row => !row.item || visible(row.item)),
    taught: s.taught.filter(({ box }) => visible(box)),
    replyEdits: Object.fromEntries(Object.entries(s.replyEdits).filter(([id]) => visible(id))),
    newerMail: Object.fromEntries(Object.entries(s.newerMail).filter(([id]) => visible(id))),
    unavailableFeedDetails: Object.fromEntries(Object.entries(s.unavailableFeedDetails).filter(([id, { item }]) => visible(id) && shown(item))),
  })
  if (removed || mail?.length !== s.mail?.length || feed.length !== s.feed.length || suggestions.length !== s.suggestions.length || suggestions.some((item, n) => item !== s.suggestions[n])) {
    clearSnapshot()
    host.save()
  }
}
