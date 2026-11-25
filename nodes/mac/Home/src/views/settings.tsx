import { useState, type ReactNode } from "react"
import NumberFlow from "@number-flow/react"
import { Check } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Switch } from "@/components/ui/switch"
import { Kbd } from "@/components/ui/kbd"
import { Skeleton } from "@/components/ui/skeleton"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { AppIcon } from "@/components/app-icon"
import { AppLogo } from "@/components/app-logo"
import { CommandDialog, Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command"
import { catalog } from "@/bridge/mock"
import { InlineError } from "@/components/inline-error"
import type { Settings } from "@/bridge/types"
import { useClient, useRemyState } from "@/state"

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="mb-6">
      <h2 className="mb-1.5 px-1 text-[11.5px] font-semibold text-muted-foreground">{title}</h2>
      <div className="divide-y rounded-[14px] border bg-card">{children}</div>
    </section>
  )
}

function Row({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="flex min-h-12 items-center gap-4 px-3.5 py-2.5">
      <div className="min-w-0 flex-1">
        <p className="text-[13px]">{label}</p>
        {hint && <p className="mt-0.5 text-[11.5px] leading-[16px] text-muted-foreground">{hint}</p>}
      </div>
      {children}
    </div>
  )
}

export function SettingsView() {
  const client = useClient()
  const { settings, errors, apps } = useRemyState()
  const [adding, setAdding] = useState(false)
  if (!settings) return <div className="mx-auto max-w-[620px] space-y-3 px-8 pt-4">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-28 rounded-[14px]" />)}</div>
  const set = (patch: Partial<Pick<Settings, "voice" | "suggestions" | "sounds">>) => client.send({ type: "settings.set", patch }, "settings")
  const minutes = settings.liveMinutes
  return (
    <div className="mx-auto w-full max-w-[620px] px-8 pt-2 pb-10">
      <InlineError message={errors.settings} onDismiss={() => client.clearError("settings")} />
      <div className="h-4" />
      <Group title="Voice">
        <Row label="Voice" hint={settings.voice === "live" ? "Live: Remy talks back and you can interrupt it." : "Standby: Remy waits for “Hey Remy” and answers briefly."}>
          <ToggleGroup type="single" variant="outline" size="sm" spacing={0} value={settings.voice} onValueChange={(v) => v && set({ voice: v as Settings["voice"] })}>
            <ToggleGroupItem value="live" className="px-3 text-[12px]">Live</ToggleGroupItem>
            <ToggleGroupItem value="standby" className="px-3 text-[12px]">Standby</ToggleGroupItem>
          </ToggleGroup>
        </Row>
        <Row label="Wake phrase" hint="Heard on this Mac. Audio never leaves it until you say it.">
          <span className="text-[13px] text-muted-foreground">Hey Remy</span>
        </Row>
        <Row label="Sounds" hint="Off means Remy stays quiet: no chimes.">
          <Switch checked={settings.sounds} onCheckedChange={(sounds) => set({ sounds })} aria-label="Sounds" />
        </Row>
      </Group>

      <Group title="Suggestions">
        <Row label="How often Remy suggests things" hint={settings.suggestions === "off" ? "Remy only speaks when spoken to." : settings.suggestions === "few" ? "At most 3 a day, only between tasks, never in a meeting." : "Up to 8 a day, still never in a meeting."}>
          <ToggleGroup type="single" variant="outline" size="sm" spacing={0} value={settings.suggestions} onValueChange={(v) => v && set({ suggestions: v as Settings["suggestions"] })}>
            <ToggleGroupItem value="off" className="px-3 text-[12px]">Off</ToggleGroupItem>
            <ToggleGroupItem value="few" className="px-3 text-[12px]">A few</ToggleGroupItem>
            <ToggleGroupItem value="more" className="px-3 text-[12px]">More</ToggleGroupItem>
          </ToggleGroup>
        </Row>
      </Group>

      <Group title="Keyboard">
        <Row label="Open Remy" hint="Clicking the buddy opens it too.">
          <span className="flex gap-1">{["⌃", "⌥", "Space"].map((k) => <Kbd key={k}>{k}</Kbd>)}</span>
        </Row>
      </Group>

      <Group title="Connected apps">
        {apps.length === 0 && <Row label="No apps yet" hint="Connect Gmail, Slack, Calendar or any of 1,000+ apps so Remy can see what needs you and act there."><span /></Row>}
        {apps.map((a) => (
          <Row key={a.slug} label={a.name} hint={a.status === "connected" ? a.account : a.error ?? "Needs you to sign in again"}>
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
      <CommandDialog open={adding} onOpenChange={setAdding} title="Add an app" description="Connect an app to Remy">
        <Command>
          <CommandInput placeholder="Search 1,000+ apps…" />
          <CommandList>
            <CommandEmpty>No app by that name yet.</CommandEmpty>
            <CommandGroup heading="Popular">
              {catalog.filter((c) => !apps.some((a) => a.slug === c.slug)).map((c) => (
                <CommandItem key={c.slug} value={c.name} onSelect={() => { setAdding(false); client.send({ type: "apps.connect", slug: c.slug }, "settings") }}>
                  <AppLogo src={`https://logos.composio.dev/api/${c.slug}`} name={c.name} className="size-5" /> {c.name}
                </CommandItem>
              ))}
            </CommandGroup>
          </CommandList>
        </Command>
      </CommandDialog>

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

      {minutes && minutes.total > 0 && (
        <Group title="Plan">
          <div className="px-3.5 py-3">
            <div className="flex items-baseline justify-between">
              <p className="text-[13px]">Live voice this month</p>
              <p className="text-[12px] text-muted-foreground tabular"><NumberFlow value={minutes.used} /> of {minutes.total} min</p>
            </div>
            <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-muted">
              <div className="h-full rounded-full bg-blue" style={{ width: `${(minutes.used / minutes.total) * 100}%` }} />
            </div>
          </div>
        </Group>
      )}
    </div>
  )
}
