import { useEffect, useRef, useState, type ReactNode } from "react"
import { motion } from "motion/react"
import { AnimatePresence } from "@/components/in-place"
import { appear } from "@/lib/motion"
import { WifiOff } from "lucide-react"
import { Button } from "@/components/ui/button"
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger } from "@/components/ui/alert-dialog"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Skeleton } from "@/components/ui/skeleton"
import { AppLogo } from "@/components/app-logo"
import { InlineError } from "@/components/inline-error"
import { feedSources } from "@/bridge/connections"
import type { RemyState } from "@/bridge/client"
import type { ConnectedApp, TaughtSender } from "@/bridge/types"
import { clock, dayLabel } from "@/lib/format"
import { clock as currentTime } from "@/lib/clock"
import { useClient, useRemyState } from "@/state"

export const reveal = { initial: { height: 0, opacity: 0 }, animate: { height: "auto", opacity: 1 }, exit: { height: 0, opacity: 0 }, transition: appear, className: "overflow-hidden" } as const

/** What an account's Manage button opens with: who may use the account. */
export type Uses = (slug: string, key?: string) => ReactNode

interface Connection { app: ConnectedApp; account?: string; stopped_at?: number; status: ConnectedApp["status"]; key?: string; id: string; number?: number; ambiguous?: boolean; removal?: "unconfirmed" }
export type Stopped = Connection

const accountLabel = (account?: string) => account?.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase() ?? ""

function connections(app: ConnectedApp): Connection[] {
  const legacyId = (index: number) => `legacy:${app.slug}:${index}`
  if (app.accounts) return app.accounts.map((row, i, all) => {
    const name = accountLabel(row.account)
    const duplicate = all.some((other, j) => i !== j && (other.key === row.key || accountLabel(other.account) === name))
    const ambiguous = duplicate || (all.length > 1 && !name)
    return { app, ...row, ambiguous, number: duplicate ? i + 1 : undefined, id: row.key || legacyId(i) }
  })
  const lost = (app.lost ?? []).map((row, i): Connection => ({ ...row, app, id: legacyId(i), status: app.status === "error" ? "error" : "needs_auth", stopped_at: row.stopped_at ?? app.stopped_at }))
  if (app.status !== "connected" && lost.length) return lost
  return [{ app, id: legacyId(-1), account: app.account, status: app.status, stopped_at: app.stopped_at }, ...lost]
}

export function stoppedConnections(apps: ConnectedApp[], hidden: string[] = []): Stopped[] {
  return apps.flatMap(connections).filter(({ app, status, account, id, removal }) => {
    if (status === "connected" || hidden.includes(id) || removal) return false
    const replaced = account && app.accounts?.some((other) => other.status === "connected" && other.account === account)
    return !replaced || app.lost?.some((lost) => lost.account === account)
  })
}

const accountName = (row: Connection) => [row.account, row.number && `Connection ${row.number}`].filter(Boolean).join(" · ")
const label = (row: Connection) => accountName(row) ? `${row.app.name} (${accountName(row)})` : row.app.name

/** What he taught in mailboxes still on the list, each with its mailbox's name when the app has more than one. */
export const taughtIn = (taught: TaughtSender[], apps: ConnectedApp[]): (TaughtSender & { mailbox?: string })[] => taught.flatMap((one) => {
  const app = apps.find(({ slug }) => slug === one.app)
  if (!app?.accounts || !one.connection_key) return [one]
  const box = connections(app).find(({ key }) => key === one.connection_key)
  return box ? [{ ...one, mailbox: app.accounts.length > 1 ? accountName(box) || undefined : undefined }] : []
})

/** "Gmail stopped at 9:08": when the provider ended it, or what happened when that isn't known. */
export function stopped(s: Stopped, now = currentTime()): string {
  if (s.stopped_at === undefined) return s.status === "error" ? `${label(s)}'s connection failed` : `${label(s)} signed Remy out`
  const day = dayLabel(s.stopped_at, now)
  const when = day === "Today" ? `at ${clock(s.stopped_at)}` : day === "Yesterday" ? `yesterday at ${clock(s.stopped_at)}` : `on ${day}`
  return `${label(s)} stopped ${when}`
}

/** The card's headline for every connection that stopped. */
export function brokenTitle(broken: Stopped[], now = currentTime()): string {
  if (broken.length === 1) return stopped(broken[0], now)
  const all = broken.map(label)
  return `${all.slice(0, -1).join(", ")} and ${all.at(-1)} stopped working`
}

const names = (apps: ConnectedApp[]) => apps.length > 3 ? `your ${apps.length} apps` : apps.length === 1 ? apps[0].name : `${apps.slice(0, -1).map((a) => a.name).join(", ")} and ${apps.at(-1)!.name}`

/** Why Needs you is empty, so an empty Home never looks broken. */
export function emptyReason({ apps, connection, paused }: { apps: ConnectedApp[]; connection: string; paused: boolean }): string {
  if (connection === "offline") return "Nothing new shows while Remy can't reach its servers."
  if (paused) return "Remy is paused, so it isn't checking your apps."
  const healthy = apps.filter((a) => a.status === "connected")
  const broken = apps.filter((a) => a.status !== "connected")
  if (!healthy.length && broken.length) return `Remy can't check ${names(broken)} until you reconnect.`
  if (!healthy.length) return "Nothing is waiting on you"
  const checked = `Nothing needs you in ${names(healthy)} right now.`
  return broken.length ? `${checked} ${names(broken)} ${broken.length === 1 ? "isn't" : "aren't"} checked until you reconnect.` : checked
}

/** "Retrying in 10 s", from when the Mac next tries Remy's servers. */
export function retrying(at: number | null, now = Date.now()): string {
  if (at === null) return "Retrying on its own"
  const seconds = Math.ceil((at - now) / 1000)
  return seconds > 0 ? `Retrying in ${seconds} s` : "Retrying now…"
}

const removalIdentity = (row: Connection) => JSON.stringify([row.app.slug, row.app.name, row.key, row.account, row.status])

function RemoveConnection({ row, disabled, removing, onRemove }: { row: Connection; disabled: boolean; removing: boolean; onRemove?: () => void }) {
  const client = useClient()
  const submitted = useRef(false)
  const trigger = <Button size="xs" variant="ghost" className="rounded-full text-muted-foreground" disabled={disabled || row.ambiguous || !!row.removal} aria-label={`Remove ${label(row)}`}>{removing ? "Removing…" : "Remove"}</Button>
  if (row.ambiguous || row.removal) return trigger
  const remove = () => {
    if (disabled || !row.key || submitted.current) return
    const app = client.state.apps.find(a => a.slug === row.app.slug)
    const current = app && connections(app).find(other => other.key === row.key)
    if (!current || current.ambiguous || removalIdentity(current) !== removalIdentity(row)) return
    submitted.current = true
    client.removeAccount(row.app.slug, row.key)
    onRemove?.()
  }
  return (
    <AlertDialog onOpenChange={(open) => { if (open) submitted.current = false }}>
      <AlertDialogTrigger asChild>{trigger}</AlertDialogTrigger>
      <AlertDialogContent size="sm" className="max-h-[90vh] overflow-y-auto">
        <AlertDialogHeader className="min-w-0 wrap-anywhere">
          <AlertDialogTitle>Remove this connection?</AlertDialogTitle>
          <AlertDialogDescription>Disconnect only {label(row)} from Remy. This won’t delete your account.</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction variant="destructive" disabled={disabled} onClick={remove}>Remove</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

/** Everything he can do with one account that works, behind one button. */
function Manage({ row, actions, uses, disabled, removing }: { row: Connection; actions: ReactNode; uses: ReactNode; disabled: boolean; removing: boolean }) {
  const [open, setOpen] = useState(false)
  const removable = row.key && !row.ambiguous
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild><Button size="xs" variant="ghost" className="rounded-full text-muted-foreground" disabled={removing} aria-label={`Manage ${label(row)}`}>{removing ? "Removing…" : "Manage"}</Button></PopoverTrigger>
      <PopoverContent align="end" collisionPadding={10} aria-label={label(row)} className="flex max-h-(--radix-popover-content-available-height) w-[340px] max-w-[calc(100vw-1.25rem)] flex-col gap-0 p-1.5">
        <div className="min-h-0 overflow-y-auto">
          {actions}
          {uses}
        </div>
        <div className="mt-1.5 flex min-h-9 shrink-0 items-center justify-end border-t pt-1.5 pl-1.5">
          {removable ? <RemoveConnection key={removalIdentity(row)} row={row} disabled={disabled} removing={false} onRemove={() => setOpen(false)} /> :
            <p className="flex-1 text-small text-muted-foreground">Removal unavailable</p>}
        </div>
      </PopoverContent>
    </Popover>
  )
}

function readEvidence({ app: { slug }, key, ambiguous }: Connection, state: RemyState) {
  const channel: "calendar" | "feed" = slug === "googlecalendar" ? "calendar" : "feed"
  const checks = state.checks.filter(c => c.slug === slug && c.channel === channel)
  const account = key && !ambiguous ? checks.find(c => c.key === key) : undefined
  const provider = checks.find(c => !c.key)
  const last = account?.last_success
  const when = last && last > 0 && last <= Date.now() ? new Date(last).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : undefined
  return { channel, account, provider, when }
}

const outlookMail = (row: Connection, state: RemyState) =>
  !!row.key && state.featuresCurrent && state.features.includes("mail.outlook.v1")

function readHistory(row: Connection, state: RemyState) {
  const { slug } = row.app
  if (!feedSources.has(slug) || (slug === "outlook" && !outlookMail(row, state))) return { issue: undefined, history: "No read check available" }
  const { channel, account, provider, when } = readEvidence(row, state)
  const calendar = channel === "calendar"
  const mail = slug === "gmail" || slug === "outlook"
  const check = account ?? provider
  const fault = check?.status === "failed" ? "Check failed" : check?.status === "partial" ? "Check incomplete" : undefined
  const issue = fault ? fault + (account ? "" : " for app") :
    check?.status === "unchecked" || state.stale[channel] !== undefined || state.paused ? "Not checked" : undefined
  const history = slug === "outlook" ? when ? `Last mail read ${when}` : "Mail read not verified" :
    when ? `Last ${calendar ? "calendar" : mail ? "mail" : "feed"} read ${when} · ${mail ? "Sending" : "Changes"} not verified` :
    calendar ? "Calendar reads and changes not verified" : mail ? "Reading and sending not verified" : "Feed read not verified"
  return { issue, history }
}

const homeActions = new Map<string, { read: string; change?: string }>([
  ["gmail", { read: "Read mail", change: "Draft and send replies" }],
  ["outlook", { read: "Read mail" }],
  ["googlecalendar", { read: "Read calendar events", change: "Change events on writable calendars" }],
  ["slack", { read: "Read mentions", change: "Reply to mentions" }],
  ["github", { read: "Find review requests" }],
  ["linear", { read: "Find assigned issues" }],
])

function ActionReadout({ row, state, saved }: { row: Connection; state: RemyState; saved: boolean }) {
  const { slug } = row.app
  const actions = slug === "outlook" && !outlookMail(row, state) ? undefined : homeActions.get(slug)
  const { channel, account, provider, when } = readEvidence(row, state)
  const calendar = channel === "calendar"
  const checkLabel = calendar ? "calendar check" : "read"
  const attempt = state.connectingApps[slug]
  const feedFailure = calendar ? undefined : state.feedCheckFailure
  const readingAttempt = attempt?.phase === "reading" && feedFailure?.attempts[slug] !== attempt
  const accountAttempt = (slug === "gmail" || slug === "outlook") ? attempt?.key : undefined
  const checkingAccount = readingAttempt && !!accountAttempt && !row.ambiguous && accountAttempt === row.key
  const checkingApp = (readingAttempt && !accountAttempt) || (!calendar && !feedFailure && state.reading.includes(slug))
  const accountResult = !feedFailure || (account && feedFailure.results.includes(account)) ? account : undefined
  const appResult = !feedFailure || (provider && feedFailure.results.includes(provider)) ? provider : undefined
  const appChecked = (!accountResult || accountResult.status === "unchecked") && appResult?.status === "ok"
  const status = saved ? "Read status unavailable" : state.paused ? "Checks paused" :
    checkingAccount ? "Checking this account…" : checkingApp ? "Checking app…" :
    feedFailure && !accountResult && !appResult ? "Check result unavailable" :
    !feedFailure && state.stale[channel] !== undefined ? "Waiting for a fresh check" :
    accountResult?.status === "failed" ? `Latest ${checkLabel} failed` : accountResult?.status === "partial" ? `Latest ${checkLabel} incomplete` :
    !accountResult && appResult?.status === "failed" ? `App ${checkLabel} failed` : !accountResult && appResult?.status === "partial" ? `App ${checkLabel} incomplete` :
    !feedFailure && state.errors[`load-${channel}`] ? "Check result unavailable" :
    appChecked ? calendar ? "Calendar app checked, not this account" : "App read checked, not this account" :
    accountResult?.status === "unchecked" || !when ? "Not checked for this account" : undefined
  return (
    <section aria-label="Actions in Home" className="space-y-1.5 px-1.5 py-2 wrap-anywhere">
      <h3 className="text-small font-medium text-muted-foreground">Actions in Home</h3>
      {actions ? (
        <>
          <dl className="space-y-1.5">
            <div>
              <dt className="text-body">{actions.read}</dt>
              {calendar && <dd className="text-small text-muted-foreground">Event reads not verified</dd>}
              {status && <dd className="text-small text-muted-foreground">{status}</dd>}
              {!saved && when && <dd className="text-small text-muted-foreground">Last successful {checkLabel} {when}</dd>}
            </div>
            {actions.change && <div>
              <dt className="text-body">{actions.change}</dt>
              <dd className="text-small text-muted-foreground">Not verified for this account</dd>
            </div>}
          </dl>
          {slug === "outlook" && <p className="text-small text-muted-foreground">Reply in Outlook.</p>}
          {slug === "gmail" && (status === "Latest read failed" || status === "Latest read incomplete") &&
            <p className="text-small text-muted-foreground">Check again from Mail.</p>}
        </>
      ) : <p className="text-small text-muted-foreground">{slug === "outlook" ? "Outlook Mail action details aren’t available." : "No action checks shown for this connection."}</p>}
    </section>
  )
}

function ConnectionRow({ row, notice = false, uses }: { row: Connection; notice?: boolean; uses?: Uses }) {
  const client = useClient()
  const state = useRemyState()
  const { errors, connection, stale, removing, connectingApps } = state
  const { app, status, key } = row
  const pending = !!key && removing.includes(key)
  const saved = connection !== "online" || stale.apps !== undefined || !!errors["load-apps"] || !state.loaded.apps
  const disabled = removing.length > 0 || saved
  const phase = connectingApps[app.slug]?.phase
  const signingIn = phase === "opening" || phase === "browser"
  const target = `connect-${app.slug}`
  const connected = status === "connected" && !row.removal
  const description = row.removal ? "Removal not confirmed · Remy isn't reading it" : connected ? saved ? "Saved connection" : "Connected" : status === "error" ? "Connection failed" : "Signed out"
  const who = connected && uses?.(app.slug, key)
  const read = connected && !saved ? readHistory(row, state) : undefined
  const manage = connected && !!uses
  const details = [accountName(row), description, !who && (!key || row.ambiguous) && "Removal unavailable", read?.issue].filter(Boolean).join(" · ")
  return (
    <div className="px-3.5 py-2.5 wrap-anywhere">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <div className="flex min-w-0 flex-[1_1_150px] items-center gap-2.5">
          <AppLogo src={app.logo} name={app.name} className={notice ? "size-4 shrink-0" : "size-6 shrink-0"} />
          {notice ? <p className="min-w-0 font-medium">{stopped(row)}</p> : (
            <div className="min-w-0">
              <div className="flex flex-wrap items-baseline gap-x-2">
                <p className="text-body">{app.name}</p>
                {read && <p className="min-w-0 text-small text-muted-foreground">{details}</p>}
              </div>
              <p className="mt-0.5 text-small text-muted-foreground">{read?.history ?? details}</p>
            </div>
          )}
        </div>
        <div className="ml-auto flex flex-wrap items-center gap-1">
          {status !== "connected" && !row.removal && (
            <Button size="xs" variant={notice ? "outline" : "pill"} className="rounded-full px-2.5" disabled={disabled || signingIn} aria-label={`Reconnect ${label(row)}`} onClick={() => client.send({ type: "apps.connect", slug: app.slug }, target)}>Reconnect</Button>
          )}
          {manage ? <Manage row={row} actions={<ActionReadout row={row} state={state} saved={saved} />} uses={who} disabled={disabled} removing={pending} /> : key && !(notice && row.ambiguous) && <RemoveConnection key={removalIdentity(row)} row={row} disabled={disabled} removing={pending} />}
          {notice && <Button size="xs" variant="ghost" className="rounded-full text-muted-foreground" aria-label={`Hide ${label(row)} notice`} disabled={pending} onClick={() => client.hideNotice(row.id)}>Hide</Button>}
        </div>
      </div>
      {key && <InlineError message={errors[`remove-${key}`]} onDismiss={() => client.clearError(`remove-${key}`)} />}
      {status !== "connected" && <InlineError message={errors[target]} onDismiss={() => client.clearError(target)} />}
    </div>
  )
}

export function AppConnections({ others = false, uses }: { others?: boolean; uses?: Uses }) {
  const client = useClient()
  const { apps, loaded, errors, connection, stale } = useRemyState()
  const rows = apps.flatMap(connections)
  const failure = errors["load-apps"]
  return (
    <>
      {connection === "offline" ? (
        <div className="flex items-center gap-2 px-3.5 py-3 text-small text-muted-foreground"><WifiOff className="size-3.5 shrink-0" /> Offline</div>
      ) : failure ? (
        <div className="px-3.5 pb-2.5 wrap-anywhere"><InlineError message={failure} onRetry={() => client.loadApps()} /></div>
      ) : !loaded.apps || stale.apps !== undefined ? (
        rows.length ? <p role="status" className="px-3.5 py-3 text-small text-muted-foreground">Checking connections…</p> :
          [0, 1].map((i) => <div key={i} className="flex items-center gap-3 px-3.5 py-3"><Skeleton className="size-6 rounded-md" /><Skeleton className="h-3 w-40" /></div>)
      ) : !rows.length && !others && (
        <p className="px-3.5 py-4 text-body font-medium">No apps yet</p>
      )}
      {rows.map((row) => <ConnectionRow key={row.id} row={row} uses={uses} />)}
    </>
  )
}

/** The apps that stopped and that he hasn't hidden, once this is known to be current. */
export function useStopped(): Stopped[] {
  const { apps, connection, hiddenNotices, stale, errors } = useRemyState()
  return connection !== "online" || stale.apps !== undefined || errors["load-apps"] ? [] : stoppedConnections(apps, hiddenNotices)
}

export const StoppedRows = ({ rows }: { rows: Stopped[] }) => rows.map((row) => <ConnectionRow key={row.id} row={row} notice />)

export function BrokenApps() {
  const broken = useStopped()
  if (!broken.length) return null
  return (
    <section aria-label="Apps that stopped working" role="status" className="mx-5 mb-2 max-h-[28vh] divide-y overflow-y-auto rounded-xl bg-muted text-small">
      <StoppedRows rows={broken} />
    </section>
  )
}

/** When the Mac next tries Remy's servers, counting down while it's on screen. */
export function Retrying() {
  const { retryAt } = useRemyState()
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (retryAt === null) return
    setNow(Date.now())
    const tick = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(tick)
  }, [retryAt])
  return <>{retrying(retryAt, now)}</>
}

/** Whether the Mac can't reach Remy's servers, once the Mac itself has answered. */
export function useOffline() {
  const { connection, loaded } = useRemyState()
  return connection === "offline" && loaded.node
}

/** Shown while the Mac can't reach Remy's servers: what's wrong and when it tries again. */
export function OfflineNotice() {
  const client = useClient()
  const offline = useOffline()
  return (
    <AnimatePresence initial={false}>
      {offline && (
        <motion.div {...reveal}>
          <div className="mx-5 mb-2 flex items-center gap-3 rounded-xl bg-muted px-3.5 py-2.5 text-small">
            <WifiOff className="size-4 shrink-0 text-muted-foreground" />
            <p className="min-w-0 flex-1"><span role="status" className="font-medium">Can't reach Remy's servers</span> <span className="tabular text-muted-foreground">· <Retrying /></span></p>
            <Button size="xs" variant="outline" className="rounded-full" onClick={() => client.reconnect()}>Try again</Button>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  )
}
