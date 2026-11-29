import { useEffect, useState, type ReactNode } from "react"
import NumberFlow from "@number-flow/react"
import { Check } from "lucide-react"
import { motion } from "motion/react"
import { Button } from "@/components/ui/button"
import { Kbd } from "@/components/ui/kbd"
import { Skeleton } from "@/components/ui/skeleton"
import { AppIcon } from "@/components/app-icon"
import { AppLogo } from "@/components/app-logo"
import { Switch } from "@/components/ui/switch"
import { AppBrowser } from "@/components/app-browser"
import { PlacePicker } from "@/components/place-picker"
import { FeedbackDialog } from "@/components/feedback"
import type { SuggestionKind } from "@/bridge/types"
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

export function Row({ label, hint, morph, children }: { label: string; hint?: string; morph?: string; children: ReactNode }) {
  return (
    <div data-morph={morph} className="flex min-h-12 items-center gap-4 px-3.5 py-2.5">
      <div className="min-w-0 flex-1">
        <p className="text-[13px]">{label}</p>
        {hint && <p className="mt-0.5 text-[11.5px] leading-[16px] text-muted-foreground">{hint}</p>}
      </div>
      {children}
    </div>
  )
}

const tvSetup = { kind: "tv", id: "setup" } as const

/** This month's plan: one percentage, of whichever limit is closest, and when it resets. Hidden for anyone without a plan. */
function PlanGroup() {
  const { usage, billing, features } = useRemyState()
  const testBilling = features.includes("billing.test")
  const open = () => openDetail({ kind: "plan", id: "change" })
  if (!usage) return testBilling ? (
    <Group title="Plan">
      <Row label={billing?.grant_source === "beta" ? "Beta access" : billing?.state === "free" ? "Free" : "Test billing"}
        hint={billing?.grant_source === "beta" ? "Your beta limits still apply" : billing?.state === "free" ? "No active subscription" : "Checking plan status…"}>
        <Button size="xs" variant="outline" className="rounded-full px-2.5" onClick={open}>See plans</Button>
      </Row>
    </Group>
  ) : null
  const percent = planPercent(usage)
  const paused = isPaused(usage)
  const top = usage.plan === PLANS[PLANS.length - 1].id
  const trial = usage.plan === TRIAL.id
  const upgrade = !testBilling && !top && (trial || percent >= 80)
  const accessEnd = accessUntil(billing)
  const status = billing?.state === "past_due" ? "Payment failed. Quick answers only." : accessEnd ?
    `Access until ${accessEnd}` : trial ? (usage.ends_at ? daysLeft(usage.ends_at, clock()) : null) :
    `${paused ? "Big jobs wait until" : "Limits reset"} ${renewsOn(resetsAt(usage.month))}`
  return (
    <Group title="Plan">
      <div data-morph={morphId({ kind: "plan", id: "change" })} className="px-3.5 pt-3 pb-3.5">
        <div className="flex items-center gap-4">
          <div className="min-w-0 flex-1">
            <p className="truncate text-[13px] font-medium">{planName(usage.plan)}</p>
            <p className="mt-0.5 text-[11.5px] leading-[16px] text-muted-foreground tabular">{status}</p>
            {testBilling && usage.live && (
              <p className="mt-0.5 text-[11.5px] leading-[16px] text-muted-foreground tabular">
                {Math.floor(usage.live.limit / 60).toLocaleString()} Live minutes {trial ? "in this trial" : "this month"}
              </p>
            )}
          </div>
          <NumberFlow value={percent} suffix="%" className="text-[15px] font-semibold tracking-[-0.01em] tabular" aria-label={`${percent}% used`} />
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
  )
}

const kinds: Record<SuggestionKind, string> = { brief: "Morning brief", nudge: "Heads-ups", follow_up: "Follow-ups", offer: "Offers" }

export function SettingsView({ go }: { go?: (view: View) => void }) {
  const client = useClient()
  const { settings, errors, apps, devices, proactive, place, mutes, features } = useRemyState()
  useEffect(() => { client.send({ type: "feed.mutes" }) }, [client])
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
  const [adding, setAdding] = useState(false)
  const [feedback, setFeedback] = useState(false)
  if (!settings) return <div className="mx-auto max-w-[620px] space-y-3 px-8 pt-4">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-28 rounded-[14px]" />)}</div>
  return (
    <div className="mx-auto w-full max-w-[620px] px-8 pt-2 pb-10">
      <InlineError message={errors.settings} onDismiss={() => client.clearError("settings")} />
      <div className="h-4" />
      <Group title="Voice">
        <Row label="Listen for “Hey Remy”">
          <Switch checked={settings.wake?.on ?? true} onCheckedChange={(on) => client.send({ type: "wake.settings", on }, "settings")} aria-label="Listen for “Hey Remy”" />
        </Row>
      </Group>

      {(settings.eyes || settings.tv) && (
        <Group title="Labs">
          {settings.eyes && <Row
            label="Use my eyes"
            hint={settings.eyes.camera === "unavailable"
              ? "No camera to read right now. With the lid closed, this needs an external camera."
              : "While you talk, the camera tells Remy what “this” means. It stays on this Mac, and nothing is saved."}
          >
            <Switch checked={settings.eyes.on} disabled={settings.eyes.camera === "unavailable" && !settings.eyes.on} onCheckedChange={(on) => client.send({ type: "eyes.settings", on }, "settings")} aria-label="Use my eyes" />
          </Row>}
          {settings.eyes?.on && settings.eyes.camera !== "unavailable" && (settings.eyes.camera === "denied" ? (
            <Row label="Camera">
              <Button size="xs" variant="outline" className="rounded-full px-2.5" onClick={() => client.send({ type: "permission.request", app: "Camera" }, "settings")}>Allow…</Button>
            </Row>
          ) : (
            <Row label="Calibration">
              <Button size="xs" variant="outline" className="rounded-full px-2.5" onClick={() => client.send({ type: "eyes.calibrate" }, "settings")}>{settings.eyes.calibrated ? "Recalibrate" : "Calibrate"}</Button>
            </Row>
          ))}
          {settings.tv && (
            <Row label="Control my TV">
              <Switch checked={settings.tv.on} onCheckedChange={(on) => client.send({ type: "tv.settings", on }, "settings")} aria-label="Control my TV" />
            </Row>
          )}
          {settings.tv?.on && (
            <Row label={settings.tv.tv?.name ?? "No TV yet"} hint={settings.tv.tv?.host} morph={morphId(tvSetup)}>
              <span className="flex gap-1">
                {settings.tv.tv && <Button size="xs" variant="ghost" className="rounded-full px-2.5 text-muted-foreground" aria-label={`Forget ${settings.tv.tv.name}`} onClick={() => client.send({ type: "tv.forget" }, "settings")}>Forget</Button>}
                <Button size="xs" variant="outline" className="rounded-full px-2.5" onClick={() => openDetail(tvSetup)}>{settings.tv.tv ? "Change…" : "Set up…"}</Button>
              </span>
            </Row>
          )}
        </Group>
      )}

      <Group title="Keyboard">
        <Row label="Open Remy">
          <span className="flex gap-1">{["⌃", "⌥", "Space"].map((k) => <Kbd key={k}>{k}</Kbd>)}</span>
        </Row>
      </Group>

      <Group title="Connected apps">
        {apps.length === 0 && <Row label="No apps yet"><span /></Row>}
        {apps.map((a) => (
          <Row key={a.slug} label={a.name} hint={a.status === "connected" ? a.account : a.error ?? "Signed out"}>
            <span className="-order-1"><AppLogo src={a.logo} name={a.name} className="size-6" /></span>
            {a.status === "connected" ? (
              <Button size="xs" variant="ghost" className="rounded-full px-2.5 text-muted-foreground" onClick={() => client.send({ type: "apps.disconnect", slug: a.slug }, "settings")}>Disconnect</Button>
            ) : (
              <Button size="xs" variant="outline" className="rounded-full px-2.5" onClick={() => client.send({ type: "apps.connect", slug: a.slug }, "settings")}>Reconnect</Button>
            )}
          </Row>
        ))}
        <div className="px-3.5 py-2.5">
          <Button size="sm" variant="outline" className="rounded-full px-3" onClick={() => setAdding(true)}>Add an app…</Button>
        </div>
      </Group>
      <AppBrowser open={adding} onOpenChange={setAdding} />

      {devices && go && (
        <Group title="Your devices">
          <Row label={devices.length === 1 ? "1 device" : devices.length + " devices"}>
            <Button size="xs" variant="outline" className="rounded-full px-3" onClick={() => go("devices")}>Open Devices</Button>
          </Row>
        </Group>
      )}

      {proactive && (
        <Group title="Proactive">
          <Row label="Suggestions from Remy">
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
                <Row key={m.id} label={`Not suggesting ${m.label}`}>
                  <Button size="xs" variant="ghost" className="rounded-full px-2.5 text-muted-foreground" onClick={() => client.send({ type: "suggestions.settings", unmute: m.id }, "settings")}>Turn back on</Button>
                </Row>
              ))}
            </>
          )}
        </Group>
      )}

      {mutes.length > 0 && (
        <Group title="Muted in Needs you">
          {mutes.map((m) => (
            <Row key={m.app + m.id} label={m.name} hint={m.id}>
              <span className="-order-1"><AppLogo src={apps.find((a) => a.slug === m.app)?.logo ?? `https://logos.composio.dev/api/${m.app}`} name={m.app} className="size-6" /></span>
              <Button size="xs" variant="ghost" className="rounded-full px-2.5 text-muted-foreground" onClick={() => client.send({ type: "feed.unmute", app: m.app, sender: m.id }, "settings")}>Unmute</Button>
            </Row>
          ))}
        </Group>
      )}

      <Group title="Location">
        <Row label={place && place.source !== "ip" ? place.city : "Not set"}>
          <PlacePicker><Button size="xs" variant="outline" className="rounded-full px-2.5">Change…</Button></PlacePicker>
        </Row>
      </Group>

      <Group title="On this Mac">
        {settings.apps.map((a) => (
          <Row key={a.app} label={a.app}>
            <span className="-order-1"><AppIcon app={a.app} /></span>
            {a.granted ? (
              <span className="flex items-center gap-1 text-[12px] text-muted-foreground"><Check className="size-3.5 text-lime-600 dark:text-lime" /> Allowed</span>
            ) : (
              <Button size="xs" variant="outline" className="rounded-full px-2.5" onClick={() => client.send({ type: "permission.request", app: a.app }, "settings")}>Allow…</Button>
            )}
          </Row>
        ))}
      </Group>

      <Group title="Help">
        <Row label="Send feedback">
          <Button size="xs" variant="outline" className="rounded-full px-2.5" onClick={() => setFeedback(true)}>Send…</Button>
        </Row>
      </Group>
      <FeedbackDialog open={feedback} onOpenChange={setFeedback} />

      <PlanGroup />
    </div>
  )
}
