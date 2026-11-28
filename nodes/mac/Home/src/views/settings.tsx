import { useEffect, useState, type ReactNode } from "react"
import NumberFlow from "@number-flow/react"
import { Check, Laptop, Monitor, Smartphone, Tv } from "lucide-react"
import { motion } from "motion/react"
import { QRCodeSVG } from "qrcode.react"
import { Button } from "@/components/ui/button"
import { Kbd } from "@/components/ui/kbd"
import { Skeleton } from "@/components/ui/skeleton"
import { AppIcon } from "@/components/app-icon"
import { AppLogo } from "@/components/app-logo"
import { Switch } from "@/components/ui/switch"
import { AppBrowser } from "@/components/app-browser"
import { PlacePicker } from "@/components/place-picker"
import { FeedbackDialog } from "@/components/feedback"
import type { Device, DeviceLinkError, SuggestionKind } from "@/bridge/types"
import { InlineError } from "@/components/inline-error"
import { morphId, openDetail } from "@/lib/detail"
import { PLANS, TRIAL, daysLeft, isPaused, planName, planPercent, renewsOn, resetsAt } from "@/lib/plans"
import { clock } from "@/lib/clock"
import { cn } from "@/lib/utils"
import { spring, useClient, useRemyState } from "@/state"

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="mb-6">
      <h2 className="mb-1.5 px-1 text-[11.5px] font-semibold text-muted-foreground">{title}</h2>
      <div className="divide-y rounded-[14px] border bg-card">{children}</div>
    </section>
  )
}

function Row({ label, hint, morph, children }: { label: string; hint?: string; morph?: string; children: ReactNode }) {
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

const deviceIcons = { mac: Laptop, windows: Monitor, ios: Smartphone, tv: Tv }
const linkErrors: Record<DeviceLinkError, string> = {
  rate_limited: "Too many codes for now. Try again in a few minutes.",
  no_account: "Sign in first, then add your devices.",
  unavailable: "Codes aren't available right now. Try again later.",
}

/** The devices in this home, and a code to add one: the iPhone scans it, a PC or another Mac types it. The TV, where this home has TV control, sets up here or in Labs. */
function Devices({ devices }: { devices: Device[] }) {
  const client = useClient()
  const { deviceCode, errors, settings } = useRemyState()
  const tv = settings?.tv
  const setUpTv = () => {
    if (!tv?.on) client.send({ type: "tv.settings", on: true }, "settings")
    openDetail(tvSetup)
  }
  const [adding, setAdding] = useState(false)
  const [joined, setJoined] = useState(devices.length)
  useEffect(() => { if (adding) client.linkDevice() }, [adding, client])
  useEffect(() => {
    if (!adding || !deviceCode || !("code" in deviceCode)) return
    const renew = setTimeout(() => client.linkDevice(), Math.max(deviceCode.expires_at - clock() - 15_000, 5_000))
    return () => clearTimeout(renew)
  }, [adding, deviceCode, client])
  useEffect(() => {
    if (adding && devices.length > joined) setAdding(false)
    setJoined(devices.length)
  }, [adding, devices.length, joined])
  return (
    <Group title="Your devices">
      {devices.map((d) => {
        const Icon = d.kind ? deviceIcons[d.kind] : Monitor
        return (
          <Row key={d.id} label={d.name} hint={d.this ? "This Mac" : !d.kind ? "Setting up" : d.online ? "Online" : "Offline"}>
            <span className="-order-1 grid size-6 place-items-center text-muted-foreground"><Icon className="size-[18px]" strokeWidth={1.6} aria-hidden /></span>
            {!d.this && <Button size="xs" variant="ghost" className="rounded-full px-2.5 text-muted-foreground" onClick={() => client.send({ type: "device.remove", device: d.id }, "devices")}>Remove</Button>}
          </Row>
        )
      })}
      {tv && (
        <Row label={tv.tv?.name ?? "TV"} hint={!tv.tv ? "Not set up" : tv.on ? "Remy can control it" : "TV control is off"}>
          <span className="-order-1 grid size-6 place-items-center text-muted-foreground"><Tv className="size-[18px]" strokeWidth={1.6} aria-hidden /></span>
          <Button size="xs" variant="outline" className="rounded-full px-2.5" onClick={setUpTv}>{tv.tv ? "Change…" : "Set up…"}</Button>
        </Row>
      )}
      {adding ? (
        <div className="flex items-start gap-4 px-3.5 py-3">
          {deviceCode && "code" in deviceCode ? (
            <>
              <div className="shrink-0 rounded-lg bg-white p-1.5"><QRCodeSVG value={deviceCode.url} size={96} level="M" aria-label="Code for your iPhone" /></div>
              <div className="min-w-0 flex-1">
                <p className="text-[13px] font-medium">Add a device</p>
                <p className="mt-0.5 text-[11.5px] leading-[16px] text-muted-foreground">On an iPhone, point the camera at the code. On a PC or another Mac, open Remy and type this where it asks for a code.</p>
                <p className="mt-2 font-mono text-[18px] font-semibold tracking-[0.12em] select-all">{deviceCode.code.slice(0, 3)}-{deviceCode.code.slice(3)}</p>
                <p className="text-[11px] text-muted-foreground">Good for 10 minutes.</p>
              </div>
            </>
          ) : (
            <p className="flex-1 py-1 text-[12.5px] text-muted-foreground">{deviceCode && "error" in deviceCode ? linkErrors[deviceCode.error] : errors.devices ?? <Skeleton className="h-4 w-40" />}</p>
          )}
          <Button size="xs" variant="ghost" className="rounded-full px-2.5 text-muted-foreground" onClick={() => setAdding(false)}>Done</Button>
        </div>
      ) : (
        <div className="px-3.5 py-2.5">
          <Button size="sm" variant="outline" className="rounded-full px-3" onClick={() => setAdding(true)}>Add a device…</Button>
          <InlineError message={errors.devices} onDismiss={() => client.clearError("devices")} />
        </div>
      )}
    </Group>
  )
}

/** This month's plan: one percentage, of whichever limit is closest, and when it resets. Hidden for anyone without a plan. */
function PlanGroup() {
  const { usage } = useRemyState()
  if (!usage) return null
  const percent = planPercent(usage)
  const paused = isPaused(usage)
  const top = usage.plan === PLANS[PLANS.length - 1].id
  const trial = usage.plan === TRIAL.id
  const upgrade = !top && (trial || percent >= 80)
  const open = () => openDetail({ kind: "plan", id: "change" })
  return (
    <Group title="Plan">
      <div data-morph={morphId({ kind: "plan", id: "change" })} className="px-3.5 pt-3 pb-3.5">
        <div className="flex items-center gap-4">
          <div className="min-w-0 flex-1">
            <p className="truncate text-[13px] font-medium">{planName(usage.plan)}</p>
            <p className="mt-0.5 text-[11.5px] leading-[16px] text-muted-foreground tabular">{trial ? (usage.ends_at ? daysLeft(usage.ends_at, clock()) : null) : `${paused ? "Big jobs wait until" : "Resets"} ${renewsOn(resetsAt(usage.month))}`}</p>
          </div>
          <NumberFlow value={percent} suffix="%" className="text-[15px] font-semibold tracking-[-0.01em] tabular" aria-label={`${percent}% used`} />
          <Button size="xs" variant={upgrade ? "default" : "outline"} className="rounded-full px-2.5" onClick={open}>{upgrade ? "Upgrade" : "Change plan"}</Button>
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

export function SettingsView() {
  const client = useClient()
  const { settings, errors, apps, devices, proactive, place, mutes, features } = useRemyState()
  useEffect(() => { client.send({ type: "feed.mutes" }) }, [client])
  const usageReady = features.includes("usage.get")
  useEffect(() => { client.loadUsage() }, [client, usageReady])
  const [adding, setAdding] = useState(false)
  const [feedback, setFeedback] = useState(false)
  if (!settings) return <div className="mx-auto max-w-[620px] space-y-3 px-8 pt-4">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-28 rounded-[14px]" />)}</div>
  return (
    <div className="mx-auto w-full max-w-[620px] px-8 pt-2 pb-10">
      <InlineError message={errors.settings} onDismiss={() => client.clearError("settings")} />
      <div className="h-4" />
      <Group title="Voice">
        <Row label="Wake phrase">
          <span className="text-[13px] text-muted-foreground">Hey Remy</span>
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

      {devices && features.includes("devices.link") && <Devices devices={devices} />}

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
