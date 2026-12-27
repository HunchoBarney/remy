import type { RemyState } from "./client"
import type { CalEvent, ConnectedApp, FeedItem, Inbound, SourceCheck, Suggestion } from "./types"

export type Attempt = { phase: "opening" | "browser" | "unverified" | "reading"; key?: string; name?: string; startedEmpty?: boolean; id: string; /** When Connect was pressed, in ms. */ at?: number; /** Another account beside the ones connected. */ add?: true }
export type Check = Omit<SourceCheck, "status"> & { channel: "calendar" | "feed"; status: SourceCheck["status"] | "unchecked" }
export type Removal = { slug: string; key: string }

export const feedSources = new Set(["gmail", "googlecalendar", "outlook", "slack", "github", "linear"])

export function active(app?: ConnectedApp) {
  if (!app || app.status !== "connected") return []
  return app.accounts?.filter(a => a.status === "connected" && !a.removal).map(a => a.key) ?? [app.account ?? ""]
}

/** What an app is called, for one whose sign-in may have ended before he has it. */
export function appName({ apps, catalog, connectingApps }: Pick<RemyState, "apps" | "catalog" | "connectingApps">, slug: string) {
  const known = [...apps, ...catalog?.apps ?? []].find(app => app.slug === slug) ?? connectingApps[slug]
  return known?.name ?? { gmail: "Gmail", googlecalendar: "Google Calendar" }[slug] ?? slug
}

/** The Google Calendar accounts still signed in, or null while the inventory can't say: unread, or naming no account and not read again yet. */
export function calendarKeys({ apps, loaded, removing, stale }: { apps: ConnectedApp[]; loaded: { apps?: boolean }; removing: string[]; stale: { apps?: number } }) {
  const google = apps.find(app => app.slug === "googlecalendar")
  const keys = active(google).filter(key => !removing.includes(key))
  return loaded.apps && (keys.length || removing.length || google?.accounts?.length || stale.apps === undefined) ? keys : null
}

/** Whether an account is still one of `keys`; what names no account needs any. Unknown keys rule nothing out. */
export function among(keys: string[] | null, account?: string) {
  return !keys || (account ? keys.includes(account) : keys.length > 0)
}

export function added(app: ConnectedApp, before?: ConnectedApp) {
  const previous = new Set(active(before))
  return active(app).find(key => !previous.has(key))
}

export function retainedApps(apps: ConnectedApp[], keys: Set<string>) {
  return apps.flatMap(app => {
    if (!app.accounts?.some(a => keys.has(a.key))) return [app]
    const accounts = app.accounts.filter(a => !keys.has(a.key))
    if (!accounts.length) return []
    const current = accounts.find(a => a.status === "connected") ?? accounts[0]
    return [{ ...app, accounts, status: current.status, account: current.account, stopped_at: current.stopped_at,
      lost: app.lost?.filter(entry => accounts.some(a => a.status !== "connected" && a.account === entry.account)) }]
  })
}

export function silentAccounts(state: RemyState, channel: Check["channel"], checks: Pick<Check, "slug" | "key">[] = state.checks.filter(c => c.channel === channel)) {
  const scoped = channel === "calendar" ? ["googlecalendar"] : state.features.includes("mail.outlook.v1") ? ["gmail", "outlook"] : ["gmail"]
  return scoped.flatMap(slug => {
    const app = state.apps.find(a => a.slug === slug)
    const keys = app?.accounts ? active(app) : []
    return keys.filter(key => !checks.some(c => c.slug === slug && (c.key === key || (!c.key && keys.length === 1)))).map(key => ({ slug, key }))
  })
}

export function readChecks(state: RemyState, channel: Check["channel"], checks: SourceCheck[], partial: string[] = [], reading: string[] = []) {
  const updates: Omit<Check, "channel">[] = checks.filter(c => !reading.includes(c.slug))
  for (const { slug, key } of silentAccounts(state, channel, checks)) {
    if (!partial.includes(slug) && !reading.includes(slug)) updates.push({ slug, key, checked_at: Date.now(), status: "unchecked" })
  }
  for (const slug of partial) {
    if (!checks.some(c => c.slug === slug && c.status !== "ok")) updates.push({ slug, status: "partial", checked_at: Date.now() })
  }
  return [
    ...state.checks.filter(c => c.channel !== channel || (reading.includes(c.slug) && c.status === "ok")),
    ...updates.map(check => {
      const prior = state.checks.find(c => c.slug === check.slug && c.key === check.key && c.channel === channel)
      const last_success = check.status === "ok" ? check.checked_at : check.last_success ?? prior?.last_success
      return { ...check, channel, last_success }
    }),
  ]
}

export function accountRows(state: RemyState) {
  return state.apps.flatMap(app => (app.accounts?.length ? app.accounts : [{ ...app, key: undefined }]).map(account => {
    const matching = state.checks.filter(c => c.slug === app.slug && (!c.key || c.key === account.key))
    const issue = matching.find(c => c.status !== "ok")
    const channel = app.slug === "googlecalendar" ? "calendar" : "feed"
    const check = issue ?? matching.find(c => c.channel === channel && (c.key === account.key || (!c.key && active(app).length === 1)))
    const stale = state.stale.apps !== undefined || state.stale[channel] !== undefined || state.connection !== "online" || state.paused
    const failed = state.errors["load-apps"] || state.errors[`load-${channel}`] || (feedSources.has(app.slug) && state.errors["load-feed"])
    const healthy = account.status === "connected" && !("removal" in account && account.removal) && !stale && !failed && !state.connectingApps[app.slug] && check?.status === "ok"
    return { app, account, check, healthy, label: account.account ? `${app.name} · ${account.account}` : app.name }
  }))
}

export function issues(state: RemyState) {
  const result = new Map<string, { label: string; channel: Check["channel"]; last?: number; status: Check["status"] }>()
  for (const check of state.checks) {
    if (check.status === "ok") continue
    const app = state.apps.find(a => a.slug === check.slug)
    const account = app?.accounts?.find(a => a.key === check.key)
    const name = app?.name ?? check.slug
    const label = account?.account ? `${name} · ${account.account}` : name
    result.set(`${check.channel}:${check.key ?? check.slug}`, { label, channel: check.channel, last: check.last_success, status: check.status })
  }
  for (const channel of ["feed", "calendar"] as const) {
    if (!state.errors[`load-${channel}`] || [...result.values()].some(c => c.channel === channel)) continue
    const sources = accountRows(state).filter(({ app, account }) => account.status === "connected" && !("removal" in account && account.removal) && (channel === "calendar" ? app.slug === "googlecalendar" : feedSources.has(app.slug)))
    for (const { app, account, label, check } of sources) {
      result.set(`${channel}:${account.key ?? app.slug}`, { label, channel, last: check?.last_success, status: "failed" })
    }
    if (!sources.length) result.set(channel, { label: channel === "calendar" ? "Calendar" : "Inbox", channel, status: "failed" })
  }
  return result
}

export function belongsTo(item: FeedItem | Suggestion, removal: Removal) {
  if (item.connection_key) return item.connection_key === removal.key
  if ("app" in item) return item.app === removal.slug
  return item.draft?.app === removal.slug || item.source?.some(m => m.app === removal.slug)
}

export function cleanBrief(suggestion: Suggestion, keys: Set<string>, slug?: string) {
  if (!suggestion.items) return suggestion
  const items = suggestion.items.filter(item => item.connection_key ? !keys.has(item.connection_key) : item.app !== slug)
  if (items.length === suggestion.items.length && slug !== "googlecalendar" && slug !== "outlook") return suggestion
  return { ...suggestion, items: items.map(item => item.due_at ? { ...item, why: item.why?.split(", when you also have ")[0] } : item) }
}

export function withoutPrep(event: CalEvent, slug: string) {
  return event.prep?.some(item => item.app === slug) ? { ...event, prep: event.prep.filter(item => item.app !== slug) } : event
}

export function withoutRemoved(message: Inbound, keys: Set<string>, noGmail = false): Inbound | undefined {
  if (!keys.size) return message
  const keep = (item: { connection_key?: string }) => !item.connection_key || !keys.has(item.connection_key)
  switch (message.type) {
    case "suggestion": return keep(message.suggestion) ? { ...message, suggestion: cleanBrief(message.suggestion, keys) } : undefined
    case "scan": return keep(message) ? message : undefined
    case "feed.detail": return keep(message.item) ? message : undefined
    case "feed.found": return { ...message, items: message.items.filter(keep) }
    case "calendar.found": return { ...message, events: message.events.filter(keep) }
    case "suggestions": return { ...message, suggestions: message.suggestions?.filter(keep).map(s => cleanBrief(s, keys)) }
    case "feed": return { ...message, items: message.items?.filter(keep), ...(message.mail ? { mail: message.mail.filter(keep) } : {}), checks: message.checks?.filter(c => !c.key || !keys.has(c.key)) }
    case "calendar": {
      const gone = new Set(message.calendars?.filter(c => !keep(c)).map(c => c.id))
      const events = message.events?.filter(e => !gone.has(e.calendar))
      return { ...message, calendars: message.calendars?.filter(keep), events: noGmail ? events?.map(e => withoutPrep(e, "gmail")) : events, checks: message.checks?.filter(c => !c.key || !keys.has(c.key)) }
    }
    case "error": return message.calendar_permissions ? { ...message, calendar_permissions: message.calendar_permissions.filter(keep) } : message
    case "calendar.prep": return noGmail ? undefined : message
    case "tasks": {
      const gone = new Set(message.lists?.filter(l => !keep(l)).map(l => l.id))
      return { ...message, lists: message.lists?.filter(keep), tasks: message.tasks?.filter(t => !gone.has(t.list)) }
    }
    default: return message
  }
}
