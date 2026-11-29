import { useEffect, useRef, useState, type ReactNode } from "react"
import NumberFlow from "@number-flow/react"
import { AudioLines, CalendarDays, Camera, Check, Gauge, Hand, Info, LayoutGrid, ListChecks, Lock, MapPin, Mic, MonitorSmartphone, PersonStanding, ScreenShare, Search, Settings2, UserRound, WifiOff, Workflow, type LucideIcon } from "lucide-react"
import { AnimatePresence, motion } from "motion/react"
import { useTheme } from "next-themes"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Kbd } from "@/components/ui/kbd"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger } from "@/components/ui/alert-dialog"
import { AppLogo } from "@/components/app-logo"
import { RemyMark } from "@/components/remy-mark"
import { Switch } from "@/components/ui/switch"
import { AppBrowser } from "@/components/app-browser"
import { PlacePicker } from "@/components/place-picker"
import { FeedbackDialog } from "@/components/feedback"
import type { SettingKey, SuggestionKind } from "@/bridge/types"
import { InlineError } from "@/components/inline-error"
import { morphId, openDetail } from "@/lib/detail"
import { PLANS, TRIAL, accessUntil, daysLeft, isPaused, planName, planPercent, renewsOn, resetsAt } from "@/lib/plans"
import { clock } from "@/lib/clock"
import { cn } from "@/lib/utils"
import { spring, useClient, useRemyState } from "@/state"
import type { View } from "@/shell"

export function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="mb-6">
      <h2 className="mb-1.5 px-1 text-[11.5px] font-semibold text-muted-foreground">{title}</h2>
      <div className="divide-y rounded-[14px] border bg-card">{children}</div>
    </section>
  )
}

export function Row({ label, hint, morph, children }: { label: string; hint?: ReactNode; morph?: string; children: ReactNode }) {
  return (
    <div data-morph={morph} className="flex min-h-12 items-center gap-4 px-3.5 py-2.5">
      <div className="min-w-0 flex-1">
        <p className="text-[13px] break-words">{label}</p>
        {hint && <p className="mt-0.5 text-[11.5px] leading-[16px] break-words text-muted-foreground">{hint}</p>}
      </div>
      {children}
    </div>
  )
}

export type SettingsSection = "account" | "plan" | "voice" | "permissions" | "apps" | "devices" | "privacy" | "general" | "about"

const sections: { id: SettingsSection; label: string; icon: LucideIcon; tint: string; blurb: string; keywords: string }[] = [
  { id: "account", label: "Account", icon: UserRound, tint: "bg-zinc-500", blurb: "Who's signed in on this Mac, and which home it belongs to.", keywords: "sign out invite email home name" },
  { id: "plan", label: "Plan and usage", icon: Gauge, tint: "bg-blue-500", blurb: "Your plan, what you've used this month, and when it resets.", keywords: "beta billing limits usage upgrade subscription tasks" },
  { id: "voice", label: "Voice", icon: AudioLines, tint: "bg-pink-500", blurb: "How you talk to Remy.", keywords: "hey remy wake listen sounds chime microphone shortcut keyboard" },
  { id: "permissions", label: "Permissions", icon: Hand, tint: "bg-sky-500", blurb: "What macOS lets Remy use on this Mac.", keywords: "microphone accessibility screen recording automation location calendar reminders camera allow privacy" },
  { id: "apps", label: "Apps", icon: LayoutGrid, tint: "bg-violet-500", blurb: "Accounts Remy can read and act in.", keywords: "connected gmail slack notion muted needs you disconnect reconnect" },
  { id: "devices", label: "Devices", icon: MonitorSmartphone, tint: "bg-teal-500", blurb: "Your other computers, your phone and your TV.", keywords: "iphone pc windows tv link" },
  { id: "privacy", label: "Privacy", icon: Lock, tint: "bg-indigo-500", blurb: "What Remy keeps, and how to clear it.", keywords: "memory learning forget delete crash reports remove uninstall data" },
  { id: "general", label: "General", icon: Settings2, tint: "bg-zinc-500", blurb: "Appearance, startup and the small things.", keywords: "appearance dark light theme login startup pause floating menu bar location suggestions labs eyes" },
  { id: "about", label: "About and Help", icon: Info, tint: "bg-zinc-500", blurb: "Version, updates and getting help.", keywords: "version update feedback logs export whats new help" },
]

const notes = import.meta.glob("../../../release-notes/*.md", { query: "?raw", import: "default", eager: true }) as Record<string, string>

function initials(name: string) {
  const words = name.trim().split(/\s+/).filter(Boolean)
  const first = (word: string) => [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(word)][0]?.segment ?? ""
  return (first(words[0] ?? "") + (words.length > 1 ? first(words[words.length - 1]) : "")).toUpperCase() || "?"
}

function Tile({ id, size = "sm" }: { id: SettingsSection; size?: "sm" | "lg" }) {
  const { settings } = useRemyState()
  const s = sections.find((x) => x.id === id)!
  const account = id === "account" && size === "sm" ? settings?.account : undefined
  if (account) return <span aria-hidden className="grid size-[22px] shrink-0 place-items-center rounded-full bg-gradient-to-b from-zinc-400 to-zinc-500 text-[9px] font-semibold text-white">{initials(account.name)}</span>
  return <span aria-hidden className={cn("grid shrink-0 place-items-center text-white shadow-[inset_0_1px_0_rgb(255_255_255/0.2)]", size === "lg" ? "size-10 rounded-[11px]" : "size-[22px] rounded-[6px]", s.tint)}><s.icon className={size === "lg" ? "size-5" : "size-3.5"} strokeWidth={2} /></span>
}

function Confirm({ label, title, text, action, onConfirm, destructive = true }: { label: string; title: string; text: string; action: string; onConfirm: () => void; destructive?: boolean }) {
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <Button size="xs" variant="outline" className={cn("shrink-0 rounded-full px-2.5", destructive && "text-destructive")}>{label}</Button>
      </AlertDialogTrigger>
      <AlertDialogContent size="sm">
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{text}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction variant={destructive ? "destructive" : "default"} onClick={onConfirm}>{action}</AlertDialogAction>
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
  const { settings } = useRemyState()
  const a = settings?.account
  if (!a) return (
    <Group title="Account">
      <Row label="Account details aren't available yet" hint="They appear once this Mac finishes signing in. If this stays empty, quit and reopen Remy."><span /></Row>
    </Group>
  )
  return (
    <>
      <div className="mb-6 flex items-center gap-4 rounded-[14px] border bg-card px-4 py-4">
        <span aria-hidden className="grid size-12 shrink-0 place-items-center rounded-full bg-gradient-to-b from-zinc-400 to-zinc-500 text-[17px] font-semibold text-white">{initials(a.name)}</span>
        <div className="min-w-0 flex-1">
          <p className="truncate text-[15px] font-semibold tracking-[-0.01em]">{a.name}</p>
          <p className="truncate text-[12.5px] text-muted-foreground">{a.email}</p>
        </div>
      </div>
      <Group title="Home">
        <Row label={a.home} hint={a.mac + " is signed in to this home."}><span /></Row>
      </Group>
      <Group title="Switch or sign out">
        <Row label="Use a different invite" hint="Move this Mac to another home with a new invite code.">
          <Confirm label="Use Invite…" destructive={false} title="Use a different invite?" text={"This Mac leaves " + a.home + " and Remy asks for a new invite code. Your memory and apps stay with " + a.home + "."} action="Continue" onConfirm={() => client.send({ type: "account.sign_out", invite: true }, "settings")} />
        </Row>
        <Row label="Sign out" hint="Remy stops listening and working on this Mac until you sign in again. Your memory and connected apps stay with your home.">
          <Confirm label="Sign Out…" title="Sign out of Remy?" text="Remy stops on this Mac until you sign in again with an invite code." action="Sign Out" onConfirm={() => client.send({ type: "account.sign_out" }, "settings")} />
        </Row>
      </Group>
    </>
  )
}

function Plan() {
  const { usage, billing, features, connection } = useRemyState()
  const testBilling = features.includes("billing.test")
  const open = () => openDetail({ kind: "plan", id: "change" })
  if (!usage) return testBilling ? (
    <Group title="Plan">
      <Row label={billing?.grant_source === "beta" ? "Beta access" : billing?.state === "free" ? "Free" : "Test billing"}
        hint={billing?.grant_source === "beta" ? "Your beta limits still apply" : billing?.state === "free" ? "No active subscription" : "Checking plan status…"}>
        <Button size="xs" variant="outline" className="rounded-full px-2.5" onClick={open}>See plans</Button>
      </Row>
    </Group>
  ) : (
    <Group title="Plan">
      <Row label="Remy Beta" hint="Free while Remy is in beta. Your beta limits still apply.">
        <span className="shrink-0 rounded-full bg-blue/12 px-2 py-0.5 text-[11px] font-medium text-blue">Beta</span>
      </Row>
      <Row label="Usage this month" hint={connection === "offline" ? "Shows again when Remy reconnects." : "Shows here once your home is on a plan."}><span className="shrink-0 text-[12px] text-faint">Not tracked</span></Row>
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
              <p className="truncate text-[13px] font-medium">{planName(usage.plan)}</p>
              <p className="mt-0.5 text-[11.5px] leading-[16px] text-muted-foreground tabular">{status}</p>
            </div>
            <NumberFlow value={percent} suffix="%" className="text-[15px] font-semibold tracking-[-0.01em] tabular" aria-label={percent + "% used"} />
            <Button size="xs" variant={upgrade ? "default" : "outline"} className="rounded-full px-2.5" onClick={open}>{testBilling ? "Manage plan" : upgrade ? "Upgrade" : "Change plan"}</Button>
          </div>
          <div className="mt-3 h-1 overflow-hidden rounded-full bg-muted" aria-hidden>
            <motion.div
              className={cn("h-full origin-left rounded-full transition-colors duration-300", paused ? "bg-coral" : percent >= 80 ? "bg-amber-500" : "bg-blue")}
              initial={false}
              animate={{ scaleX: percent / 100 }}
              transition={spring}
            />
          </div>
        </div>
      </Group>
      <Group title="This month">
        <Row label="Tasks Remy did"><span className="shrink-0 text-[13px] tabular text-muted-foreground">{usage.tasks.toLocaleString()}</span></Row>
        {usage.live && (
          <Row label="Live voice" hint={trial ? "In this trial" : undefined}>
            <span className="shrink-0 text-[13px] tabular text-muted-foreground">{Math.round(usage.live.seconds / 60).toLocaleString()} of {Math.floor(usage.live.limit / 60).toLocaleString()} min</span>
          </Row>
        )}
      </Group>
    </>
  )
}

function Voice() {
  const client = useClient()
  const set = useSet()
  const { settings, paused } = useRemyState()
  if (!settings) return null
  return (
    <>
      {paused && (
        <div className="mb-5 flex items-center gap-3 rounded-[12px] bg-muted px-3.5 py-2.5">
          <p className="min-w-0 flex-1 text-[12.5px]">Remy is paused. It won't listen or act until you resume.</p>
          <Button size="xs" className="shrink-0 rounded-full px-2.5" onClick={() => client.send({ type: "pause", on: false }, "pause")}>Resume</Button>
        </div>
      )}
      <Group title="Voice">
        <Row label="Listen for “Hey Remy”">
          <Switch checked={settings.wake?.on ?? true} onCheckedChange={(on) => client.send({ type: "wake.settings", on }, "settings")} aria-label="Listen for “Hey Remy”" />
        </Row>
        <Row label="Sounds" hint="A soft sound when Remy starts and stops listening. Off by default.">
          <Switch checked={settings.sounds ?? false} onCheckedChange={(on) => set("sounds", on)} aria-label="Sounds" />
        </Row>
        <Row label="Microphone" hint="Remy uses the input chosen in System Settings → Sound."><span className="shrink-0 text-[12px] text-muted-foreground">Mac default</span></Row>
      </Group>
      <Group title="Keyboard">
        <Row label="Open Remy" hint="Opens this window from any app.">
          <span className="flex shrink-0 gap-1">{["⌃", "⌥", "Space"].map((k) => <Kbd key={k}>{k}</Kbd>)}</span>
        </Row>
      </Group>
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
  const { settings } = useRemyState()
  const [asked, setAsked] = useState<string[]>([])
  if (!settings) return null
  const list = [...settings.apps, ...(settings.eyes?.on ? [{ app: "Camera", granted: settings.eyes.camera === "allowed" }] : [])]
  const missing = list.filter((p) => !p.granted).length
  return (
    <>
      <p className={cn("mb-5 flex items-center gap-2 text-[12.5px]", missing ? "text-muted-foreground" : "text-foreground")}>
        {missing ? (list.length - missing) + " of " + list.length + " allowed. Remy can't do some things until you allow the rest." : <><Check className="size-4 text-lime-600 dark:text-lime" /> Everything Remy needs is allowed.</>}
      </p>
      <Group title="On this Mac">
        {list.map((p) => {
          const meta = permissions[p.app]
          const Icon = meta?.icon ?? Hand
          const waiting = !p.granted && asked.includes(p.app)
          return (
            <Row key={p.app} label={p.app} hint={meta?.why}>
              <span className="-order-1 grid size-7 shrink-0 place-items-center rounded-[8px] bg-muted text-muted-foreground"><Icon className="size-4" strokeWidth={1.75} /></span>
              {p.granted ? (
                <span className="flex shrink-0 items-center gap-1 text-[12px] text-muted-foreground"><Check className="size-3.5 text-lime-600 dark:text-lime" /> Allowed</span>
              ) : waiting ? (
                <span className="flex shrink-0 items-center gap-1.5 text-[12px] text-muted-foreground"><Spinner className="size-3" /> Waiting for macOS</span>
              ) : (
                <Button size="xs" variant="outline" className="shrink-0 rounded-full px-2.5" onClick={() => { setAsked((a) => [...a, p.app]); client.send({ type: "permission.request", app: p.app }, "settings") }}>Allow…</Button>
              )}
            </Row>
          )
        })}
      </Group>
      <p className="px-1 text-[11.5px] leading-[16px] text-muted-foreground">Turning one off in System Settings stops the parts of Remy that need it.</p>
    </>
  )
}

function Apps() {
  const client = useClient()
  const { apps, mutes, loaded, connection } = useRemyState()
  const [adding, setAdding] = useState(false)
  return (
    <>
      <Group title="Connected apps">
        {!loaded.apps && [0, 1].map((i) => <div key={i} className="flex items-center gap-3 px-3.5 py-3"><Skeleton className="size-6 rounded-md" /><Skeleton className="h-3 w-40" /></div>)}
        {loaded.apps && apps.length === 0 && (connection === "offline" ? (
          <div className="flex items-start gap-2 px-3.5 py-4 text-[12.5px] text-muted-foreground"><WifiOff className="mt-0.5 size-3.5 shrink-0" /> Your apps show here again when Remy reconnects.</div>
        ) : (
          <div className="px-3.5 py-4">
            <p className="text-[13px] font-medium">No apps yet</p>
            <p className="mt-0.5 text-[11.5px] leading-[16px] text-muted-foreground">Connect Gmail, Slack or Notion and Remy can read what's new and do things there for you.</p>
          </div>
        ))}
        {apps.map((a) => (
          <Row key={a.slug} label={a.name} hint={a.status === "connected" ? a.account : a.error ?? "Signed out"}>
            <span className="-order-1"><AppLogo src={a.logo} name={a.name} className="size-6" /></span>
            {a.status === "connected" ? (
              <Button size="xs" variant="ghost" className="shrink-0 rounded-full px-2.5 text-muted-foreground" onClick={() => client.send({ type: "apps.disconnect", slug: a.slug }, "settings")}>Disconnect</Button>
            ) : (
              <Button size="xs" variant="outline" className="shrink-0 rounded-full px-2.5" onClick={() => client.send({ type: "apps.connect", slug: a.slug }, "settings")}>Reconnect</Button>
            )}
          </Row>
        ))}
        <div className="px-3.5 py-2.5">
          <Button size="sm" variant="outline" className="rounded-full px-3" onClick={() => setAdding(true)}>Add an app…</Button>
        </div>
      </Group>
      <AppBrowser open={adding} onOpenChange={setAdding} />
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
    </>
  )
}

const tvSetup = { kind: "tv", id: "setup" } as const

function Devices({ go }: { go?: (view: View) => void }) {
  const client = useClient()
  const { devices, settings } = useRemyState()
  return (
    <>
      <Group title="Your devices">
        {devices === null ? (
          <div className="flex items-center gap-3 px-3.5 py-3.5"><Skeleton className="h-3 w-48" /></div>
        ) : (
          <Row label={devices.length <= 1 ? "Just this Mac" : devices.length + " devices"} hint={devices.length > 1 ? devices.map((d) => d.name).join(", ") : "Add your iPhone, a PC or another Mac to ask Remy from there."}>
            {go && <Button size="xs" variant="outline" className="shrink-0 rounded-full px-3" onClick={() => go("devices")}>{devices.length > 1 ? "Open Devices" : "Add a Device…"}</Button>}
          </Row>
        )}
      </Group>
      {settings?.tv && (
        <Group title="TV">
          <Row label="Control my TV" hint="Remy can play, pause and change the volume on a TV on this network.">
            <Switch checked={settings.tv.on} onCheckedChange={(on) => client.send({ type: "tv.settings", on }, "settings")} aria-label="Control my TV" />
          </Row>
          {settings.tv.on && (
            <Row label={settings.tv.tv?.name ?? "No TV yet"} hint={settings.tv.tv?.host} morph={morphId(tvSetup)}>
              <span className="flex shrink-0 gap-1">
                {settings.tv.tv && <Button size="xs" variant="ghost" className="rounded-full px-2.5 text-muted-foreground" aria-label={"Forget " + settings.tv.tv.name} onClick={() => client.send({ type: "tv.forget" }, "settings")}>Forget</Button>}
                <Button size="xs" variant="outline" className="rounded-full px-2.5" onClick={() => openDetail(tvSetup)}>{settings.tv.tv ? "Change…" : "Set up…"}</Button>
              </span>
            </Row>
          )}
        </Group>
      )}
    </>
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
          {go && <Button size="xs" variant="outline" className="shrink-0 rounded-full px-2.5" onClick={() => go("memory")}>Open Memory</Button>}
        </Row>
        <Row label="Forget everything" hint="Deletes every fact and your whole chat history. You can't undo this.">
          <Confirm label="Forget…" title="Forget everything?" text="Remy forgets every fact and deletes your whole chat history. You can't undo this." action="Forget Everything" onConfirm={() => client.send({ type: "memory.forget", ids: "all" }, "settings")} />
        </Row>
      </Group>
      <Group title="Diagnostics">
        <Row label="Send crash reports" hint="If Remy quits unexpectedly, it sends a report to the Remy team. On by default.">
          <Switch checked={settings?.crash_reports ?? true} onCheckedChange={(on) => set("crash_reports", on)} aria-label="Send crash reports" />
        </Row>
      </Group>
      <Group title="This Mac">
        <Row label="Remove Remy from this Mac" hint="Quits Remy and deletes it and its settings from this Mac. Your home, memory and apps stay in your account.">
          <Confirm label="Remove…" title="Remove Remy from this Mac?" text="Remy quits and deletes itself and its settings from this Mac. Your home, memory and connected apps stay in your account." action="Remove Remy" onConfirm={() => client.send({ type: "remy.remove" }, "settings")} />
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

function General() {
  const client = useClient()
  const set = useSet()
  const { settings, paused, place, proactive } = useRemyState()
  const { theme, setTheme } = useTheme()
  if (!settings) return null
  const login = settings.login ?? "off"
  return (
    <>
      <Group title="Appearance">
        <div role="radiogroup" aria-label="Appearance" className="flex gap-5 px-3.5 py-3.5">
          {looks.map(([value, label]) => (
            <button key={value} role="radio" aria-checked={theme === value} onClick={() => setTheme(value)} className="group flex flex-col items-center gap-1.5 outline-none">
              <span className={cn("rounded-[10px] p-0.5 ring-2 transition-[box-shadow,transform] duration-150 ease-out group-active:scale-[0.97] group-focus-visible:ring-blue/50", theme === value ? "ring-blue" : "ring-transparent")}><Look kind={value} /></span>
              <span className={cn("text-[12px]", theme === value ? "font-medium" : "text-muted-foreground")}>{label}</span>
            </button>
          ))}
        </div>
      </Group>
      <Group title="Startup">
        <Row label="Open at login" hint={login === "approval" ? "Waiting for your OK in System Settings → General → Login Items." : undefined}>
          {login === "approval" ? (
            <Button size="xs" variant="outline" className="shrink-0 rounded-full px-2.5" onClick={() => client.send({ type: "open", target: "x-apple.systempreferences:com.apple.LoginItems-Settings.extension" }, "settings")}>Open Login Items…</Button>
          ) : (
            <Switch checked={login === "on"} onCheckedChange={(on) => set("login", on)} aria-label="Open at login" />
          )}
        </Row>
      </Group>
      <Group title="While Remy runs">
        <Row label="Pause Remy" hint="Stops listening and working until you resume.">
          <Switch checked={paused} onCheckedChange={(on) => client.send({ type: "pause", on }, "pause")} aria-label="Pause Remy" />
        </Row>
        <Row label="Show Remy on screen" hint="The little Remy that shows what it's doing while it works.">
          <Switch checked={settings.floating ?? true} onCheckedChange={(on) => set("floating", on)} aria-label="Show Remy on screen" />
        </Row>
        <Row label="Next event in the menu bar" hint="Shows your next event's title by the Remy icon. Turn it off before you share your screen.">
          <Switch checked={settings.menu_events ?? true} onCheckedChange={(on) => set("menu_events", on)} aria-label="Next event in the menu bar" />
        </Row>
      </Group>
      <Group title="Location">
        <Row label={!place ? "Not set" : place.source === "ip" ? "Near " + place.city : place.city} hint={place?.source === "ip" ? "Approximate, from your network. Set a city for exact weather." : place?.source === "mac" ? "From this Mac's location." : "Used for weather and travel times."}>
          <PlacePicker><Button size="xs" variant="outline" className="shrink-0 rounded-full px-2.5">{place?.source === "set" ? "Change…" : "Set City…"}</Button></PlacePicker>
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
                  <input type="time" value={proactive.brief_at} onChange={(e) => client.send({ type: "suggestions.settings", brief_at: e.target.value }, "settings")} className="rounded-md border bg-background px-2 py-1 text-[12.5px] tabular" aria-label="Morning brief time" />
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
      {settings.eyes && (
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
              <Button size="xs" variant="outline" className="shrink-0 rounded-full px-2.5" onClick={() => client.send({ type: "permission.request", app: "Camera" }, "settings")}>Allow…</Button>
            </Row>
          ) : (
            <Row label="Calibration">
              <Button size="xs" variant="outline" className="shrink-0 rounded-full px-2.5" onClick={() => client.send({ type: "eyes.calibrate" }, "settings")}>{settings.eyes.calibrated ? "Recalibrate" : "Calibrate"}</Button>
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
  const update = v?.update
  const check = () => client.send({ type: "update.check" }, "settings")
  const whatsNew = (v && notes["../../../release-notes/" + v.version + ".md"]?.split("\n").filter((l) => l.startsWith("- ")).map((l) => l.slice(2))) ?? []
  return (
    <>
      <div className="mb-6 flex flex-col items-center rounded-[14px] border bg-card px-4 pt-6 pb-5 text-center">
        <RemyMark size={56} />
        <p className="mt-3 text-[17px] font-semibold tracking-[-0.01em]">Remy</p>
        {v && <p className="mt-0.5 text-[12px] text-muted-foreground tabular">Version {v.version} ({v.build})</p>}
        <div className="mt-4 grid h-7 place-items-center">
          <AnimatePresence mode="popLayout" initial={false}>
            <motion.div key={update ?? "idle"} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.15, ease: [0.23, 1, 0.32, 1] }} className="flex items-center gap-2 text-[12.5px]">
              {update === "checking" ? (
                <span className="flex items-center gap-1.5 text-muted-foreground"><Spinner className="size-3" /> Checking for updates…</span>
              ) : update === "current" ? (
                <>
                  <span className="flex items-center gap-1 text-muted-foreground"><Check className="size-3.5 text-lime-600 dark:text-lime" /> Remy is up to date</span>
                  <Button size="xs" variant="ghost" className="rounded-full px-2 text-muted-foreground" onClick={check}>Check Again</Button>
                </>
              ) : update === "available" ? (
                <>
                  <span>Remy {v?.latest} is ready</span>
                  <Button size="xs" className="rounded-full px-2.5" onClick={check}>Update…</Button>
                </>
              ) : (
                <Button size="xs" variant="outline" className="rounded-full px-2.5" onClick={check}>Check for Updates</Button>
              )}
            </motion.div>
          </AnimatePresence>
        </div>
      </div>
      {whatsNew.length > 0 && (
        <Group title={"What's new in " + v!.version}>
          <ul className="space-y-1.5 px-3.5 py-3 text-[12.5px] leading-[18px]">
            {whatsNew.map((n) => <li key={n} className="flex gap-2"><span aria-hidden className="mt-[7px] size-1 shrink-0 rounded-full bg-faint" />{n}</li>)}
          </ul>
        </Group>
      )}
      <Group title="Help">
        <Row label="Send feedback" hint="Tell the Remy team what's working and what isn't.">
          <Button size="xs" variant="outline" className="shrink-0 rounded-full px-2.5" onClick={() => setFeedback(true)}>Send…</Button>
        </Row>
        <Row label="Export logs" hint="Saves Remy's recent logs as a zip in Downloads. Look through it before you share it.">
          <Button size="xs" variant="outline" className="shrink-0 rounded-full px-2.5" onClick={() => { client.send({ type: "logs.export" }, "settings"); toast("Saving Remy's logs to Downloads") }}>Export…</Button>
        </Row>
      </Group>
      <FeedbackDialog open={feedback} onOpenChange={setFeedback} />
    </>
  )
}

export function SettingsView({ go, section }: { go?: (view: View) => void; section?: SettingsSection }) {
  const client = useClient()
  const { settings, errors, features } = useRemyState()
  const [current, setCurrent] = useState<SettingsSection>(section ?? "account")
  const [query, setQuery] = useState("")
  const root = useRef<HTMLDivElement>(null)
  useEffect(() => { if (section) setCurrent(section) }, [section])
  useEffect(() => {
    client.send({ type: "feed.mutes" })
    client.send({ type: "suggestions.settings" })
  }, [client])
  const usageReady = features.includes("usage.get")
  const testBilling = features.includes("billing.test")
  useEffect(() => {
    client.loadUsage()
    if (!testBilling) return
    const refresh = () => { if (document.visibilityState === "visible") client.loadUsage() }
    const interval = window.setInterval(refresh, 8_000)
    window.addEventListener("focus", refresh)
    return () => { window.clearInterval(interval); window.removeEventListener("focus", refresh) }
  }, [client, usageReady, testBilling])
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  const shown = sections.filter((s) => words.every((w) => (s.label + " " + s.keywords).toLowerCase().includes(w)))
  const pick = (id: SettingsSection) => {
    setCurrent(id)
    root.current?.closest(".overflow-y-auto")?.scrollTo({ top: 0 })
  }
  const meta = sections.find((s) => s.id === current)!
  return (
    <div ref={root} className="@container mx-auto w-full max-w-[860px] px-8 pt-2 pb-10">
      <div className="flex gap-8 @max-[640px]:flex-col @max-[640px]:gap-4">
        <nav aria-label="Settings sections" className="sticky top-2 z-10 w-[196px] shrink-0 self-start @max-[640px]:static @max-[640px]:w-full">
          <label className="mb-2 flex h-7 items-center gap-1.5 rounded-[8px] bg-muted px-2 text-muted-foreground focus-within:ring-2 focus-within:ring-blue/40 @max-[640px]:hidden">
            <Search className="size-3.5 shrink-0" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter" && shown[0]) { pick(shown[0].id); setQuery("") } if (e.key === "Escape") setQuery("") }}
              placeholder="Search"
              aria-label="Search settings"
              className="min-w-0 flex-1 bg-transparent text-[12.5px] text-foreground outline-none placeholder:text-muted-foreground"
            />
          </label>
          <ul className="space-y-px @max-[640px]:flex @max-[640px]:gap-1 @max-[640px]:space-y-0 @max-[640px]:overflow-x-auto @max-[640px]:pb-1">
            {shown.map((s) => (
              <li key={s.id} className="@max-[640px]:shrink-0">
                <button
                  onClick={() => pick(s.id)}
                  aria-current={current === s.id ? "page" : undefined}
                  className={cn("flex w-full items-center gap-2.5 rounded-[8px] px-2 py-[5px] text-left text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-blue/40", current === s.id ? "bg-foreground/[0.07] font-medium dark:bg-white/[0.09]" : "hover:bg-foreground/[0.04]")}
                >
                  <Tile id={s.id} />
                  <span className="truncate">{s.id === "account" && settings?.account ? settings.account.name : s.label}</span>
                </button>
              </li>
            ))}
            {shown.length === 0 && <li className="px-2 py-1.5 text-[12px] text-muted-foreground">No settings match “{query}”.</li>}
          </ul>
        </nav>
        <div className="min-w-0 max-w-[560px] flex-1">
          <header className="mb-5 flex items-center gap-3">
            <Tile id={current} size="lg" />
            <div className="min-w-0">
              <h1 className="text-[20px] leading-[26px] font-semibold tracking-[-0.015em]">{meta.label}</h1>
              <p className="text-[12.5px] text-muted-foreground">{meta.blurb}</p>
            </div>
          </header>
          <InlineError message={errors.settings} onDismiss={() => client.clearError("settings")} />
          {errors.settings && <div className="h-4" />}
          {!settings ? (
            <div className="space-y-3">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-24 rounded-[14px]" />)}</div>
          ) : (
            <>
              {current === "account" && <Account />}
              {current === "plan" && <Plan />}
              {current === "voice" && <Voice />}
              {current === "permissions" && <Permissions />}
              {current === "apps" && <Apps />}
              {current === "devices" && <Devices go={go} />}
              {current === "privacy" && <Privacy go={go} />}
              {current === "general" && <General />}
              {current === "about" && <About />}
            </>
          )}
        </div>
      </div>
    </div>
  )
}
