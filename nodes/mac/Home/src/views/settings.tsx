import { useEffect, useRef, useState, type ReactNode } from "react"
import NumberFlow from "@number-flow/react"
import { ArrowRight, CalendarDays, Camera, Check, Hand, ListChecks, MapPin, Mic, PersonStanding, ScreenShare, Workflow, type LucideIcon } from "lucide-react"
import { motion } from "motion/react"
import { useTheme } from "next-themes"
import { Button } from "@/components/ui/button"
import { Kbd } from "@/components/ui/kbd"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger } from "@/components/ui/alert-dialog"
import { AppLogo } from "@/components/app-logo"
import { RemyMark } from "@/components/remy-mark"
import { Switch } from "@/components/ui/switch"
import { AppBrowser } from "@/components/app-browser"
import { useWhoopApp } from "@/components/whoop"
import { AppConnections, taughtIn, type Uses } from "@/components/connection-notice"
import { PlacePicker } from "@/components/place-picker"
import { FeedbackDialog } from "@/components/feedback"
import type { PlanUsage, SettingKey, Settings, SuggestionKind } from "@/bridge/types"
import { InlineError } from "@/components/inline-error"
import { morphId, openDetail } from "@/lib/detail"
import { PLANS, TRIAL, accessUntil, daysLeft, isPaused, planName, planPercent, renewsOn, resetsAt } from "@/lib/plans"
import { clock } from "@/lib/clock"
import { setDither, useDither } from "@/lib/dither"
import { cn } from "@/lib/utils"
import { PHONE_FEATURE } from "@/bridge/phone"
import { Group, Row } from "./settings-group"
import { PhoneSettings } from "./phone-settings"
import { spring, useClient, useRemyState } from "@/state"
import type { View } from "@/shell"

export { Group, Row }

export type SettingsSection = "account" | "plan" | "voice" | "phone" | "permissions" | "apps" | "devices" | "privacy" | "general" | "about"

const sections: { id: SettingsSection; label: string; group: number }[] = [
  { id: "account", label: "Account", group: 0 },
  { id: "plan", label: "Plan and usage", group: 0 },
  { id: "voice", label: "Voice", group: 1 },
  { id: "phone", label: "Phone", group: 1 },
  { id: "permissions", label: "Permissions", group: 1 },
  { id: "apps", label: "Apps", group: 1 },
  { id: "devices", label: "Devices", group: 1 },
  { id: "privacy", label: "Privacy", group: 2 },
  { id: "general", label: "General", group: 2 },
  { id: "about", label: "About and Help", group: 3 },
]

/** Sections with enough groups to fill two columns in a wide window. */
const halves = new Set<SettingsSection>(["account", "voice", "privacy", "general", "about"])

const notes = import.meta.glob("../../../release-notes/*.md", { query: "?raw", import: "default", eager: true }) as Record<string, string>

function initials(name: string) {
  const words = name.trim().split(/\s+/).filter(Boolean)
  const first = (word: string) => [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(word)][0]?.segment ?? ""
  return (first(words[0] ?? "") + (words.length > 1 ? first(words[words.length - 1]) : "")).toUpperCase() || "?"
}

export function Confirm({ label, title, text, action, onConfirm, destructive = true }: { label: string; title: string; text: string; action: string; onConfirm: () => void; destructive?: boolean }) {
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <Button size="xs" variant="pill" className={cn("shrink-0 rounded-full px-2.5", destructive && "text-destructive")}>{label}</Button>
      </AlertDialogTrigger>
      <AlertDialogContent size="sm">
        <AlertDialogHeader>
          <AlertDialogTitle className="line-clamp-3 wrap-anywhere">{title}</AlertDialogTitle>
          <AlertDialogDescription>{text}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction variant={destructive ? "destructive" : "primary"} onClick={onConfirm}>{action}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

function useSet() {
  const client = useClient()
  return (key: SettingKey, on: boolean) => client.send({ type: "settings.set", key, on }, "settings")
}

function Account() {
  const client = useClient()
  const { settings, features, appOnly } = useRemyState()
  const a = settings?.account
  if (!a) return (
    <Group title="Account">
      <Row label="Account details aren't available yet" hint="They appear once this Mac finishes signing in. If this stays empty, quit and reopen Remy."><span /></Row>
    </Group>
  )
  return (
    <>
      <div className="mb-6 flex items-center gap-4 rounded-[16px] border bg-card px-4 py-4 shadow-[0_1px_2px_rgb(0_0_0/0.04)]">
        <span aria-hidden className="grid size-12 shrink-0 place-items-center rounded-full bg-gradient-to-b from-zinc-400 to-zinc-500 text-[17px] font-semibold text-white">{initials(a.name)}</span>
        <div className="min-w-0 flex-1">
          <p className="truncate text-lead font-semibold tracking-[-0.01em]">{a.name}</p>
        </div>
      </div>
      <Group title="Home">
        <Row label={a.home} hint={a.mac + " is signed in to this home."}><span /></Row>
      </Group>
      {features.includes("account.sign_out") && <Group title="Switch or sign out">
        <Row label="Use a different invite" hint="Move this Mac to another home with a new invite code.">
          <Confirm label="Use Invite…" destructive={false} title="Use a different invite?" text={"This Mac leaves " + a.home + " and Remy asks for a new invite code. Your memory and apps stay with " + a.home + "."} action="Continue" onConfirm={() => client.send({ type: "account.sign_out", invite: true }, "settings")} />
        </Row>
        <Row label="Sign out" hint={appOnly ? "Your memory and connected apps stay with your home." : "Remy stops listening and working on this Mac until you sign in again. Your memory and connected apps stay with your home."}>
          <Confirm label="Sign Out…" title="Sign out of Remy?" text="Remy stops on this Mac until you sign in again with an invite code." action="Sign Out" onConfirm={() => client.send({ type: "account.sign_out" }, "settings")} />
        </Row>
      </Group>}
    </>
  )
}

function HostedAI() {
  const client = useClient()
  const { features, hosted, connection, writing, errors } = useRemyState()
  const available = features.includes("hosted.settings")
  const online = connection === "online"
  useEffect(() => {
    if (available && online) client.hostedAI()
  }, [available, online, client])
  if (!available) return null
  const busy = writing.hosted
  const error = errors.hosted
  const state = !online ? "Offline" : busy ? "Checking…" : error ? "Not confirmed" : !hosted ? "Checking…" : hosted.paused ? "Paused" : "On"
  const action = error ? "Check again" : hosted?.paused ? "Resume" : "Pause"
  return (
    <Group title="Hosted AI">
      <Row label={"Remy’s Brain · " + state} hint="New AI requests across your devices, including short replies and background tasks.">
        {online && (hosted || error) && <Button size="sm" className="shrink-0" disabled={busy}
          onClick={() => client.hostedAI(error ? undefined : !hosted?.paused)}>{action}</Button>}
      </Row>
      <p className="px-3.5 py-2.5 text-small text-muted-foreground">Requests already sent can finish. Device subscriptions, phone charges and other services are separate.</p>
      {online && error && <p role="alert" className="px-3.5 py-2.5 text-small break-words text-coral">{error}</p>}
    </Group>
  )
}

function hostedDollars(cents: number) {
  const belowCent = cents > 0 && cents < 1
  const amount = ((belowCent ? 1 : cents) / 100).toLocaleString(undefined, { style: "currency", currency: "USD" })
  return belowCent ? "<" + amount : amount
}

function liveMinutes({ seconds, limit }: NonNullable<PlanUsage["live"]>) {
  const cap = limit / 60
  const allowance = cap.toLocaleString()
  const whole = Math.floor(seconds / 60)
  const used = (seconds >= limit ? Math.max(whole, cap) : whole).toLocaleString()
  if (seconds > 0 && seconds < limit && used === allowance) return "Less than 1 min left"
  return `${seconds > 0 && seconds < 60 && seconds < limit ? "<1" : used} of ${allowance} min`
}

function HostedUsage({ usage }: { usage: PlanUsage | null }) {
  const monthEnd = usage ? resetsAt(usage.month) - 1 : NaN
  const period = usage?.plan === TRIAL.id ? "this trial" : Number.isFinite(monthEnd)
    ? new Intl.DateTimeFormat(undefined, { month: "short", year: "numeric", timeZone: "UTC" }).format(monthEnd)
    : null
  const amount = "shrink-0 text-body tabular text-muted-foreground"
  return (
    <Group title="Hosted usage">
      {usage ? <>
        <Row label="Estimated cost" hint="Recorded AI and connected-service usage can be incomplete.">
          <span className={amount}>{hostedDollars(usage.budget.cents)}</span>
        </Row>
        <Row label="Plan allowance" hint={period ? "For " + period + "." : undefined}>
          <span className={amount}>{hostedDollars(usage.budget.limit)}</span>
        </Row>
      </> : (
        <Row label="Estimate and allowance" hint="No hosted usage data to show. That doesn’t mean there was no usage.">
          <span className="shrink-0 text-small text-muted-foreground">Unavailable</span>
        </Row>
      )}
      <p className="px-3.5 py-2.5 text-small text-muted-foreground">Billed amounts aren’t shown. Signing in to a coding plan doesn’t change Remy’s hosted allowance.</p>
    </Group>
  )
}

function Plan({ personal = false }: { personal?: boolean }) {
  const { usage, billing, features, featuresCurrent, connection, appOnly, loaded } = useRemyState()
  const testBilling = features.includes("billing.test")
  const open = () => openDetail({ kind: "plan", id: "change" })
  if (!usage && !testBilling && (features.includes("hosted.settings") || (personal && (!featuresCurrent || !loaded.usage)))) return null
  if (!usage) return testBilling ? (
    <Group title="Plan">
      <Row label={billing?.grant_source === "beta" ? "Beta access" : billing?.state === "free" ? "Free" : "Test billing"}
        hint={billing?.grant_source === "beta" ? "Your beta limits still apply" : billing?.state === "free" ? "No active subscription" : "Checking plan status…"}>
        <Button size="xs" variant="pill" className="rounded-full px-2.5" onClick={open}>See plans</Button>
      </Row>
    </Group>
  ) : (
    <Group title="Plan">
      <Row label="Remy Beta" hint="Free while Remy is in beta. Your beta limits still apply.">
        <span className="shrink-0 rounded-full bg-blue/12 px-2 py-0.5 text-small font-medium text-blue">Beta</span>
      </Row>
      {!personal && <Row label="Usage this month" hint={connection === "offline" ? "Shows again when Remy reconnects." : "Shows here once your home is on a plan."}><span className="shrink-0 text-small text-faint">Not tracked</span></Row>}
    </Group>
  )
  const percent = planPercent(usage)
  const paused = isPaused(usage)
  const top = usage.plan === PLANS[PLANS.length - 1].id
  const trial = usage.plan === TRIAL.id
  const upgrade = !testBilling && !top && (trial || percent >= 80)
  const accessEnd = accessUntil(billing)
  const status = billing?.state === "past_due" ? "Payment failed. Quick answers only." : accessEnd ?
    "Access until " + accessEnd : trial ? (usage.ends_at ? daysLeft(usage.ends_at, clock()) : null) :
    (paused ? "Big jobs wait until " : "Limits reset ") + renewsOn(resetsAt(usage.month))
  return (
    <>
      <Group title="Plan">
        <div data-morph={morphId({ kind: "plan", id: "change" })} className="px-3.5 pt-3 pb-3.5">
          <div className="flex items-center gap-4">
            <div className="min-w-0 flex-1">
              <p className="truncate text-body font-medium">{planName(usage.plan)}</p>
              <p className="mt-0.5 text-small text-muted-foreground tabular">{status}</p>
            </div>
            {!personal && <NumberFlow value={percent} suffix="%" className="text-lead font-semibold tracking-[-0.01em] tabular" aria-label={percent + "% used"} />}
            <Button size="xs" variant="pill" className="rounded-full px-2.5" onClick={open}>{testBilling ? "Manage plan" : upgrade ? "Upgrade" : "Change plan"}</Button>
          </div>
          {!personal && <div className="mt-3 h-1 overflow-hidden rounded-full bg-muted" aria-hidden>
            <motion.div
              className={cn("h-full origin-left rounded-full transition-colors duration-200", paused ? "bg-coral" : percent >= 80 ? "bg-amber-500" : "bg-blue")}
              initial={false}
              animate={{ scaleX: percent / 100 }}
              transition={spring}
            />
          </div>}
        </div>
      </Group>
      <Group title="This month">
        <Row label="Tasks Remy did"><span className="shrink-0 text-body tabular text-muted-foreground">{usage.tasks.toLocaleString()}</span></Row>
        {(personal || !appOnly) && (usage.live ? (
          <Row label="Live voice" hint={personal ? (trial ? "In this trial. Separate from hosted cost." : "Separate from hosted cost.") : trial ? "In this trial" : undefined}>
            <span className="shrink-0 text-body tabular text-muted-foreground">{personal ? liveMinutes(usage.live) : `${Math.round(usage.live.seconds / 60).toLocaleString()} of ${Math.floor(usage.live.limit / 60).toLocaleString()} min`}</span>
          </Row>
        ) : personal && (
          <Row label="Live voice" hint="Missing minutes don’t mean there was no use.">
            <span className="shrink-0 text-small text-muted-foreground">Unavailable</span>
          </Row>
        ))}
      </Group>
    </>
  )
}

function Voice() {
  const client = useClient()
  const { settings, paused, appOnly } = useRemyState()
  if (!settings) return null
  return (
    <>
      {paused && (
        <div className="mb-5 flex items-center gap-3 rounded-[12px] bg-muted px-3.5 py-2.5">
          <p className="min-w-0 flex-1 text-small">Remy is paused. It won't listen or act until you resume.</p>
          <Button size="xs" className="shrink-0 rounded-full px-2.5" onClick={() => client.send({ type: "pause", on: false }, "pause")}>Resume</Button>
        </div>
      )}
      <Group title="Voice">
        <Row label="Listen for “Hey Remy”">
          <Switch checked={settings.wake?.on ?? true} onCheckedChange={(on) => client.send({ type: "wake.settings", on }, "settings")} aria-label="Listen for “Hey Remy”" />
        </Row>
        <Row label="Microphone" hint="Remy uses the input chosen in System Settings → Sound."><span className="shrink-0 text-small text-muted-foreground">Mac default</span></Row>
      </Group>
      {!appOnly && <Group title="Keyboard">
        <Row label="Open Remy" hint="Opens this window from any app.">
          <span className="flex shrink-0 gap-1">{["⌃", "⌥", "Space"].map((k) => <Kbd key={k}>{k}</Kbd>)}</span>
        </Row>
      </Group>}
    </>
  )
}

const permissions: Record<string, { icon: LucideIcon; why: string }> = {
  Microphone: { icon: Mic, why: "Hears “Hey Remy” and what you say next." },
  Accessibility: { icon: PersonStanding, why: "Clicks, types and scrolls for you." },
  "Screen Recording": { icon: ScreenShare, why: "Sees the window it's working in." },
  Automation: { icon: Workflow, why: "Works in apps like Mail, Safari and Music." },
  Location: { icon: MapPin, why: "Weather and travel times for where you are." },
  Calendar: { icon: CalendarDays, why: "Reads and adds your events." },
  Reminders: { icon: ListChecks, why: "Reads and adds your to-dos." },
  Camera: { icon: Camera, why: "Lets “Use my eyes” in Labs see where you look." },
}

function Permissions() {
  const client = useClient()
  const { settings, appOnly } = useRemyState()
  const [asked, setAsked] = useState<string[]>([])
  useEffect(() => setAsked([]), [settings])
  useEffect(() => {
    const clear = () => setAsked([])
    window.addEventListener("focus", clear)
    return () => window.removeEventListener("focus", clear)
  }, [])
  if (!settings) return null
  const list = appOnly
    ? settings.apps.filter(({ app }) => app === "Calendar" || app === "Reminders")
    : [...settings.apps, ...(settings.eyes?.on ? [{ app: "Camera", granted: settings.eyes.camera === "allowed" }] : [])]
  const missing = list.filter((p) => !p.granted).length
  return (
    <>
      {!appOnly && <p className={cn("mb-5 flex items-center gap-2 text-small", missing ? "text-muted-foreground" : "text-foreground")}>
        {missing ? (list.length - missing) + " of " + list.length + " allowed. Remy can't do some things until you allow the rest." : <><Check className="size-4 text-lime-600 dark:text-lime" /> Everything Remy needs is allowed.</>}
      </p>}
      <Group title="On this Mac">
        {list.map((p) => {
          const meta = permissions[p.app]
          const Icon = meta?.icon ?? Hand
          const waiting = !p.granted && asked.includes(p.app)
          return (
            <Row key={p.app} label={p.app} hint={meta?.why}>
              <span className="-order-1 grid size-7 shrink-0 place-items-center rounded-[8px] bg-muted text-muted-foreground"><Icon className="size-4" strokeWidth={1.75} /></span>
              {p.granted ? (
                <span className="flex shrink-0 items-center gap-1 text-small text-muted-foreground"><Check className="size-3.5 text-lime-600 dark:text-lime" /> Allowed</span>
              ) : waiting ? (
                <span className="flex shrink-0 items-center gap-1.5 text-small text-muted-foreground"><Spinner className="size-3" /> Waiting for macOS</span>
              ) : (
                <Button size="xs" variant="pill" className="shrink-0 rounded-full px-2.5" onClick={() => { setAsked((a) => [...a, p.app]); client.send({ type: "permission.request", app: p.app }, "settings") }}>Allow…</Button>
              )}
            </Row>
          )
        })}
      </Group>
      <p className="px-1 text-small text-muted-foreground">Turning one off in System Settings stops the parts of Remy that need it.</p>
    </>
  )
}

function Apps({ uses }: { uses?: Uses }) {
  const client = useClient()
  const { apps, mutes, taught, connection } = useRemyState()
  const lessons = taughtIn(taught, apps)
  const personal = useWhoopApp()
  const [adding, setAdding] = useState(false)
  return (
    <>
      <Group title="Connected apps">
        {!adding && personal?.row}
        <AppConnections others={!adding && !!personal?.row} uses={uses} />
        <div className="px-3.5 py-2.5">
          <Button size="sm" variant="pill" className="rounded-full px-3" disabled={connection !== "online"} onClick={() => setAdding(true)}>{uses ? "Connect an app" : "Add an app…"}</Button>
        </div>
      </Group>
      <AppBrowser open={adding} onOpenChange={setAdding} personal={personal} />
      {mutes.length > 0 && (
        <Group title="Muted in Needs you">
          {mutes.map((m) => (
            <Row key={m.app + m.id} label={m.name} hint={m.id}>
              <span className="-order-1"><AppLogo src={apps.find((a) => a.slug === m.app)?.logo ?? "https://logos.composio.dev/api/" + m.app} name={m.app} className="size-6" /></span>
              <Button size="xs" variant="ghost" className="shrink-0 rounded-full px-2.5 text-muted-foreground" onClick={() => client.send({ type: "feed.unmute", app: m.app, sender: m.id }, "settings")}>Unmute</Button>
            </Row>
          ))}
        </Group>
      )}
      {lessons.length > 0 && (
        <Group title="What you taught Remy about mail">
          {lessons.map(({ mailbox, ...t }) => (
            <Row key={t.box + t.id} label={mailbox ? `${t.name} in ${mailbox}` : t.name} hint={t.needs ? "New mail goes to Needs you" : "Stays out of Needs you unless it seems to ask you something"}>
              <span className="-order-1"><AppLogo src={apps.find((a) => a.slug === t.app)?.logo ?? "https://logos.composio.dev/api/" + t.app} name={t.app} className="size-6" /></span>
              <Button size="xs" variant="ghost" aria-label={`Forget ${t.name}${mailbox ? ` in ${mailbox}` : ""}`} className="shrink-0 rounded-full px-2.5 text-muted-foreground" onClick={() => client.send({ type: "feed.unmute", app: t.app, sender: t.id, taught: t.box }, "settings")}>Forget</Button>
            </Row>
          ))}
        </Group>
      )}
    </>
  )
}

function Devices({ go }: { go?: (view: View) => void }) {
  const client = useClient()
  const { devices, settings, errors, writing, connection } = useRemyState()
  const others = devices?.filter((d) => !d.this) ?? []
  return (
    <Group title="Your devices">
      {connection === "offline" ? (
        <Row label="Can't check your devices while offline"><span /></Row>
      ) : errors["load-devices"] ? (
        <div className="px-3.5 pb-2"><InlineError message={errors["load-devices"]} onRetry={() => client.loadDevices()} /></div>
      ) : devices === null ? (
        <div className="flex items-center px-3.5 py-4"><Skeleton className="h-3 w-48" /></div>
      ) : (
        <Row label={others.length ? devices.length + " devices" : "Just this Mac"} hint={others.length ? devices.map((d) => d.name).join(", ") : "Add your iPhone, a PC or another Mac to ask Remy from there."}>
          {go && <Button size="xs" variant="pill" className="shrink-0 rounded-full px-2.5" onClick={() => go("devices")}>{others.length ? "Open Devices" : "Add a Device"} <ArrowRight className="size-3" /></Button>}
        </Row>
      )}
      {settings?.tv && (
        <Row label="Control my TV" hint={settings.tv.tv ? `Turning this off keeps ${settings.tv.tv.name} paired.` + (settings.tv.revision ? " To remove it, choose Forget TV in Devices." : "") : "Set up your TV in Devices."}>
          <Switch checked={settings.tv.on} disabled={writing["tv-control"]} onCheckedChange={(on) => client.changeTv(on)} aria-label="Control my TV" />
        </Row>
      )}
      <InlineError message={errors["tv-control"]} onDismiss={() => client.clearError("tv-control")} />
    </Group>
  )
}

function Privacy({ go }: { go?: (view: View) => void }) {
  const client = useClient()
  const set = useSet()
  const { settings, learning, facts } = useRemyState()
  return (
    <>
      <Group title="Memory">
        <Row label="Learn from conversations" hint="Remy saves useful facts, like who's who and how you like things done.">
          <Switch checked={learning} onCheckedChange={(on) => client.send({ type: "memory.learning", on }, "settings")} aria-label="Learn from conversations" />
        </Row>
        <Row label="What Remy remembers" hint={facts.length ? facts.length + (facts.length === 1 ? " fact" : " facts") + ". See, edit or forget each one." : "See, edit or forget each fact."}>
          {go && <Button size="xs" variant="pill" className="shrink-0 rounded-full px-2.5" onClick={() => go("memory")}>Open Memory</Button>}
        </Row>
        <Row label="Forget everything" hint="Deletes every fact and your saved chat history. You can't undo this.">
          <Confirm label="Forget…" title="Forget everything?" text="Remy forgets every fact and deletes your saved chat history. You can't undo this." action="Forget Everything" onConfirm={() => client.send({ type: "memory.forget", ids: "all" }, "settings")} />
        </Row>
      </Group>
      <Group title="Diagnostics">
        <Row label="Send crash reports" hint="If Remy quits unexpectedly, it sends a report to the Remy team. On by default.">
          <Switch checked={settings?.crash_reports ?? true} onCheckedChange={(on) => set("crash_reports", on)} aria-label="Send crash reports" />
        </Row>
      </Group>
      <Group title="This Mac">
        <Row label="Remove Remy from this Mac" hint="Removes the app and its settings. Your notes stay on this Mac.">
          <Confirm label="Remove…" title="Remove Remy from this Mac?" text="Remy quits and moves to the Trash. Its settings, saved sign-in tokens and logs are deleted. Your notes, including trashed notes and saved versions, stay on this Mac. Your home, memory and connected apps stay in your account." action="Remove Remy" onConfirm={() => client.send({ type: "remy.remove" }, "settings")} />
        </Row>
      </Group>
    </>
  )
}

const kinds: Record<SuggestionKind, string> = { brief: "Morning brief", nudge: "Heads-ups", follow_up: "Follow-ups", offer: "Offers" }
const looks = [["system", "Auto"], ["light", "Light"], ["dark", "Dark"]] as const

function Look({ kind }: { kind: (typeof looks)[number][0] }) {
  const pane = (dark: boolean) => (
    <span className={cn("flex h-full flex-1 flex-col gap-1 p-1.5", dark ? "bg-zinc-800" : "bg-white")}>
      <span className={cn("h-1.5 w-2/3 rounded-full", dark ? "bg-zinc-600" : "bg-zinc-200")} />
      <span className={cn("h-1.5 w-1/2 rounded-full", dark ? "bg-zinc-700" : "bg-zinc-100")} />
      <span className="mt-auto h-2 w-1/3 self-end rounded-full bg-blue" />
    </span>
  )
  return (
    <span className="flex h-12 w-[76px] overflow-hidden rounded-[8px] border border-black/10 dark:border-white/10">
      {kind === "dark" ? pane(true) : kind === "light" ? pane(false) : <>{pane(false)}{pane(true)}</>}
    </span>
  )
}

/** Important offers reaching him outside Home (KAR-500): a notification, one spoken line, quiet nights. */
function ImportantOffers({ alerts }: { alerts: NonNullable<Settings["alerts"]> }) {
  const set = useSet()
  const client = useClient()
  const blocked = alerts.notify && alerts.permission === "off"
  return (
    <Group title="When something important lands">
      <Row
        label="Notify me"
        hint={blocked ? "Notifications are off for Remy in System Settings." : "Trips, bills due within 2 days and invitations you haven't answered. Open shows the offer; nothing is sent or changed until you say yes."}
      >
        {blocked ? (
          <Button size="xs" variant="pill" className="shrink-0 rounded-full px-2.5" onClick={() => client.send({ type: "settings.set", key: "alerts_notify", on: true }, "settings")}>Open Settings…</Button>
        ) : (
          <Switch checked={alerts.notify} onCheckedChange={(on) => set("alerts_notify", on)} aria-label="Notify me" />
        )}
      </Row>
      <Row
        label="Say it out loud"
        hint={alerts.speak && !alerts.focus_readable
          ? "Remy stays quiet until it can check your Focus, which macOS allows with Full Disk Access."
          : "One short line on this Mac, at most 3 a day, only when you're away from the keyboard, not on a call and not in a Focus."}
      >
        <Switch size="sm" checked={alerts.speak} onCheckedChange={(on) => set("alerts_speak", on)} aria-label="Say it out loud" />
      </Row>
      <Row label="Quiet at night" hint="From 10 pm to 8 am, notifications arrive without a sound and Remy doesn't speak.">
        <Switch size="sm" checked={alerts.quiet_nights} onCheckedChange={(on) => set("alerts_quiet_nights", on)} aria-label="Quiet at night" />
      </Row>
    </Group>
  )
}

function General() {
  const client = useClient()
  const set = useSet()
  const { settings, place, proactive, appOnly } = useRemyState()
  const { theme, setTheme } = useTheme()
  const dither = useDither()
  if (!settings) return null
  const login = settings.login ?? "off"
  return (
    <>
      <Group title="Appearance">
        <div role="radiogroup" aria-label="Appearance" className="flex gap-5 px-3.5 py-3.5">
          {looks.map(([value, label]) => (
            <button key={value} role="radio" aria-checked={theme === value} onClick={() => setTheme(value)} className="group flex flex-col items-center gap-1.5 outline-none">
              <span className={cn("rounded-[10px] p-0.5 ring-2 transition-[box-shadow,transform] group-active:scale-[0.97] group-focus-visible:ring-blue/50", theme === value ? "ring-blue" : "ring-transparent")}><Look kind={value} /></span>
              <span className={cn("text-small", theme === value ? "font-medium" : "text-muted-foreground")}>{label}</span>
            </button>
          ))}
        </div>
        <Row label="Dither background">
          <Switch checked={dither} onCheckedChange={setDither} aria-label="Dither background" />
        </Row>
      </Group>
      <Group title="Startup">
        <Row label="Open at login" hint={login === "approval" ? "Waiting for your OK in System Settings → General → Login Items." : login === "unavailable" ? "This copy of Remy can't open at login." : undefined}>
          {login === "approval" ? (
            <Button size="xs" variant="pill" className="shrink-0 rounded-full px-2.5" onClick={() => set("login", true)}>Open Login Items…</Button>
          ) : (
            <Switch checked={login === "on"} disabled={settings.login === undefined || login === "unavailable"} onCheckedChange={(on) => set("login", on)} aria-label="Open at login" />
          )}
        </Row>
      </Group>
      {!appOnly && <Group title="While Remy runs">
        <Row label="Show Remy on screen" hint="The little Remy that shows what it's doing while it works.">
          <Switch checked={settings.floating ?? true} onCheckedChange={(on) => set("floating", on)} aria-label="Show Remy on screen" />
        </Row>
        <Row label="Next event in the menu bar" hint="Shows your next event's title by the Remy icon. Turn it off before you share your screen.">
          <Switch checked={settings.menu_events ?? true} onCheckedChange={(on) => set("menu_events", on)} aria-label="Next event in the menu bar" />
        </Row>
      </Group>}
      <Group title="Location">
        <Row label={!place ? "Not set" : place.source === "ip" ? "Near " + place.city : place.city} hint={place?.source === "ip" ? "Approximate, from your network. Set a city for exact weather." : place?.source === "mac" ? "From this Mac's location." : "Used for weather and travel times."}>
          <PlacePicker><Button size="xs" variant="pill" className="shrink-0 rounded-full px-2.5">{place?.source === "set" ? "Change…" : "Set City…"}</Button></PlacePicker>
        </Row>
      </Group>
      {proactive && (
        <Group title="Suggestions">
          <Row label="Suggestions from Remy" hint="Remy offers to help when it notices something, like a meeting you need to leave for.">
            <Switch checked={proactive.on} onCheckedChange={(on) => client.send({ type: "suggestions.settings", on }, "settings")} aria-label="Suggestions from Remy" />
          </Row>
          {proactive.on && (
            <>
              {(Object.keys(kinds) as SuggestionKind[]).map((k) => (
                <Row key={k} label={kinds[k]}>
                  <Switch size="sm" checked={proactive.kinds[k]} onCheckedChange={(on) => client.send({ type: "suggestions.settings", kinds: { [k]: on } }, "settings")} aria-label={kinds[k]} />
                </Row>
              ))}
              {proactive.kinds.brief && (
                <Row label="Brief time">
                  <input type="time" value={proactive.brief_at} onChange={(e) => client.send({ type: "suggestions.settings", brief_at: e.target.value }, "settings")} className="rounded-md border bg-background px-2 py-1 text-small tabular" aria-label="Morning brief time" />
                </Row>
              )}
              {proactive.muted.map((m) => (
                <Row key={m.id} label={"Not suggesting " + m.label}>
                  <Button size="xs" variant="ghost" className="shrink-0 rounded-full px-2.5 text-muted-foreground" onClick={() => client.send({ type: "suggestions.settings", unmute: m.id }, "settings")}>Turn back on</Button>
                </Row>
              ))}
            </>
          )}
        </Group>
      )}
      {!appOnly && settings.alerts && <ImportantOffers alerts={settings.alerts} />}
      {!appOnly && settings.eyes && (
        <Group title="Labs">
          <Row
            label="Use my eyes"
            hint={settings.eyes.camera === "unavailable"
              ? "No camera to read right now. With the lid closed, this needs an external camera."
              : "While you talk, the camera tells Remy what “this” means. It stays on this Mac, and nothing is saved."}
          >
            <Switch checked={settings.eyes.on} disabled={settings.eyes.camera === "unavailable" && !settings.eyes.on} onCheckedChange={(on) => client.send({ type: "eyes.settings", on }, "settings")} aria-label="Use my eyes" />
          </Row>
          {settings.eyes.on && settings.eyes.camera !== "unavailable" && (settings.eyes.camera === "denied" ? (
            <Row label="Camera">
              <Button size="xs" variant="pill" className="shrink-0 rounded-full px-2.5" onClick={() => client.send({ type: "permission.request", app: "Camera" }, "settings")}>Allow…</Button>
            </Row>
          ) : (
            <Row label="Calibration">
              <Button size="xs" variant="pill" className="shrink-0 rounded-full px-2.5" onClick={() => client.send({ type: "eyes.calibrate" }, "settings")}>{settings.eyes.calibrated ? "Recalibrate" : "Calibrate"}</Button>
            </Row>
          ))}
        </Group>
      )}
    </>
  )
}

function About() {
  const client = useClient()
  const { settings } = useRemyState()
  const [feedback, setFeedback] = useState(false)
  const v = settings?.version
  const whatsNew = (v && notes["../../../release-notes/" + v.version + ".md"]?.split("\n").filter((l) => l.startsWith("- ")).map((l) => l.slice(2))) ?? []
  return (
    <>
      <div className="mb-6 flex flex-col items-center rounded-[16px] border bg-card px-4 pt-6 pb-5 text-center shadow-[0_1px_2px_rgb(0_0_0/0.04)]">
        <RemyMark size={56} />
        <p className="mt-3 text-[17px] font-semibold tracking-[-0.01em]">Remy</p>
        {v && <p className="mt-0.5 text-small text-muted-foreground tabular">Version {v.version} ({v.build})</p>}
        <div className="mt-4 grid h-7 place-items-center">
          <Button size="xs" variant="pill" className="rounded-full px-2.5" onClick={() => client.send({ type: "update.check" }, "settings")}>Check for Updates</Button>
        </div>
      </div>
      {whatsNew.length > 0 && (
        <Group title={"What's new in " + v!.version}>
          <ul className="space-y-1.5 px-3.5 py-3 text-small leading-[18px]">
            {whatsNew.map((n) => <li key={n} className="flex gap-2"><span aria-hidden className="mt-[7px] size-1 shrink-0 rounded-full bg-faint" />{n}</li>)}
          </ul>
        </Group>
      )}
      <Group title="Help">
        <Row label="Send feedback" hint="Tell the Remy team what's working and what isn't.">
          <Button size="xs" variant="pill" className="shrink-0 rounded-full px-2.5" onClick={() => setFeedback(true)}>Send…</Button>
        </Row>
        <Row label="Export logs" hint="Saves Remy's recent logs as a zip where you choose. Look through it before you share it.">
          <Button size="xs" variant="pill" className="shrink-0 rounded-full px-2.5" onClick={() => client.send({ type: "logs.export" }, "settings")}>Export…</Button>
        </Row>
      </Group>
      <FeedbackDialog open={feedback} onOpenChange={setFeedback} />
    </>
  )
}

export function SettingsView({ go, section, uses, glance }: { go?: (view: View) => void; section?: SettingsSection; /** Which bots may use an account. With it, each account has one button to manage it. */ uses?: Uses; /** Shown on Account: how the home stands. With it, Settings uses a wide window. */ glance?: (pick: (section: SettingsSection) => void) => ReactNode }) {
  const client = useClient()
  const { settings, errors, features, featuresCurrent, appOnly, usage } = useRemyState()
  const [selected, setCurrent] = useState<SettingsSection>(section ?? "account")
  const root = useRef<HTMLDivElement>(null)
  useEffect(() => { if (section) setCurrent(section) }, [section])
  useEffect(() => {
    client.send({ type: "feed.mutes" })
    client.send({ type: "suggestions.settings" })
  }, [client])
  const usageReady = (!glance || featuresCurrent) && features.includes("usage.get")
  const testBilling = features.includes("billing.test")
  useEffect(() => {
    if (!usageReady) return
    client.loadUsage()
    if (!testBilling) return
    const refresh = () => { if (document.visibilityState === "visible") client.loadUsage() }
    const interval = window.setInterval(refresh, 8_000)
    window.addEventListener("focus", refresh)
    return () => { window.clearInterval(interval); window.removeEventListener("focus", refresh) }
  }, [client, usageReady, testBilling])
  const pick = (id: SettingsSection) => {
    setCurrent(id)
    root.current?.closest(".overflow-y-auto")?.scrollTo({ top: 0 })
  }
  const visible = sections.filter((s) => (s.id !== "voice" || !appOnly || settings?.talk) && (s.id !== "phone" || features.includes(PHONE_FEATURE)))
  const meta = visible.find((s) => s.id === selected) ?? visible[0]
  const current = meta.id
  return (
    <div ref={root} className={cn("@container mx-auto w-full px-8 pt-2 pb-10", glance ? "max-w-[1180px]" : "max-w-[800px]")}>
      <div className="flex gap-10 @max-[620px]:flex-col @max-[620px]:gap-5">
        <nav aria-label="Settings sections" className="sticky top-2 z-10 w-[148px] shrink-0 self-start pt-1 @max-[620px]:static @max-[620px]:w-full @max-[620px]:pt-0">
          <ul className="flex flex-col @max-[620px]:flex-row @max-[620px]:flex-wrap @max-[620px]:gap-1">
            {visible.map((s, i) => (
              <li key={s.id} className={cn(i > 0 && s.group !== visible[i - 1].group && "mt-3 @max-[620px]:mt-0")}>
                <button
                  onClick={() => pick(s.id)}
                  aria-current={current === s.id ? "page" : undefined}
                  className={cn("flex h-7 w-full items-center rounded-lg px-2.5 text-left text-body whitespace-nowrap outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/60", current === s.id ? "bg-foreground/[0.06] font-medium text-foreground dark:bg-white/[0.08]" : "text-muted-foreground hover:text-foreground")}
                >
                  {s.label}
                </button>
              </li>
            ))}
          </ul>
        </nav>
        <div className={cn("min-w-0 flex-1", glance ? "max-w-[720px] @[940px]:max-w-none" : "max-w-[580px]")}>
          <header className="mb-5 px-1">
            <h1 className="text-[20px] leading-[26px] font-semibold tracking-[-0.015em]">{meta.label}</h1>
          </header>
          <InlineError message={errors.settings} onDismiss={() => client.clearError("settings")} />
          {errors.settings && <div className="h-4" />}
          {current === "apps" ? <div className={cn(uses && "max-w-[720px]")}><Apps uses={uses} /></div> : !settings ? (
            <div className="space-y-3">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-24 rounded-[16px]" />)}</div>
          ) : (
            <div className={cn(glance && (halves.has(current) ? "@[940px]:columns-2 @[940px]:gap-6 [&>*]:break-inside-avoid" : "max-w-[720px]"))}>
              {current === "account" && <><Account />{glance?.(pick)}</>}
              {current === "plan" && <><HostedAI />{glance && <HostedUsage usage={usage} />}<Plan personal={Boolean(glance)} /></>}
              {current === "voice" && <Voice />}
              {current === "phone" && <PhoneSettings />}
              {current === "permissions" && <Permissions />}
              {current === "devices" && <Devices go={go} />}
              {current === "privacy" && <Privacy go={go} />}
              {current === "general" && <General />}
              {current === "about" && <About />}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
