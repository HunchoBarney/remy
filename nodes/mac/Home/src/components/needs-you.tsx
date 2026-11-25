import { AnimatePresence, motion } from "motion/react"
import NumberFlow from "@number-flow/react"
import { ChevronDown, RotateCw } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import type { ConnectedApp, FeedItem } from "@/bridge/types"
import { ago } from "@/lib/format"
import { clock } from "@/lib/clock"
import { cn } from "@/lib/utils"
import { spring, useClient, useRemyState } from "@/state"
import { AppLogo } from "./app-logo"
import { ConfirmCard, Empty, Section } from "./cards"
import { InlineError } from "./inline-error"

const verb: Record<FeedItem["kind"], string> = { reply: "Waiting on your reply", mention: "Mentioned you", review: "Review requested", assigned: "Assigned to you", due: "Due", invite: "Invite" }
const primary: Partial<Record<FeedItem["kind"], { label: string; action: "reply" | "rsvp" | "open" }>> = {
  reply: { label: "Draft reply", action: "reply" },
  mention: { label: "Draft reply", action: "reply" },
  invite: { label: "Accept", action: "rsvp" },
  review: { label: "Open", action: "open" },
  due: { label: "Open", action: "open" },
  assigned: { label: "Open", action: "open" },
}

function dueLabel(ms: number) {
  const hours = Math.round((ms - clock()) / 3_600_000)
  if (hours < 1) return "due now"
  if (hours < 20) return `due in ${hours} h`
  return `due ${new Date(ms).toLocaleDateString("en-US", { weekday: "short" })}`
}

function FeedRow({ item, app }: { item: FeedItem; app?: ConnectedApp }) {
  const client = useClient()
  const { errors } = useRemyState()
  const target = `feed-${item.id}`
  const act = (action: "reply" | "done" | "snooze" | "rsvp", extra: { until?: number; answer?: "yes" | "no" | "maybe" } = {}) => client.send({ type: "feed.act", item: item.id, action, ...extra }, target)
  const main = primary[item.kind]
  const tonight = new Date(clock()); tonight.setHours(18, 0, 0, 0)
  const tomorrow = new Date(clock()); tomorrow.setDate(tomorrow.getDate() + 1); tomorrow.setHours(9, 0, 0, 0)
  return (
    <div className="group flex gap-3 rounded-xl px-2.5 py-2.5 transition-colors duration-150 hover:bg-muted/60">
      <AppLogo src={app?.logo} name={app?.name ?? item.app} className="mt-0.5" />
      <div className="min-w-0 flex-1">
        <p className="flex items-baseline gap-1.5 text-[12px] text-muted-foreground">
          {item.from && <span className="truncate font-medium text-foreground">{item.from.name}</span>}
          <span className="shrink-0">{item.from?.handle ? `in ${item.from.handle}` : verb[item.kind]}</span>
          <span className="text-faint">·</span>
          <span className={cn("shrink-0 tabular", item.due_at && item.due_at - clock() < 24 * 3_600_000 && "text-coral")}>{item.due_at ? dueLabel(item.due_at) : ago(item.at, clock())}</span>
        </p>
        <p className="mt-0.5 truncate text-[13px] font-medium">{item.title}</p>
        {item.snippet && <p className="truncate text-[12px] text-muted-foreground">{item.snippet}</p>}
        <InlineError message={errors[target]} onDismiss={() => client.clearError(target)} />
      </div>
      <div className="flex shrink-0 items-start gap-1 pt-0.5">
        {main && (
          <Button
            size="xs"
            variant={main.action === "open" ? "outline" : "secondary"}
            className="rounded-full px-2.5 active:scale-[0.97]"
            onClick={() => {
              if (main.action === "open") return client.send({ type: "open", target: item.url ?? item.app })
              act(main.action, main.action === "rsvp" ? { answer: "yes" } : {})
              if (main.action === "reply") toast("Remy is drafting a reply", { description: "You'll see it before anything is sent." })
            }}
          >
            {main.label}
          </Button>
        )}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="icon-xs" variant="ghost" aria-label={`More for ${item.title}`} className="rounded-full text-muted-foreground"><ChevronDown /></Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-52">
            <DropdownMenuItem onSelect={() => { act("done"); toast("Marked done", { description: item.app === "gmail" || item.app === "slack" ? "Also marked read" : undefined }) }}>Done</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => act("snooze", { until: tonight.getTime() })}>Snooze until 6 PM</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => act("snooze", { until: tomorrow.getTime() })}>Snooze until tomorrow</DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => client.send({ type: "open", target: item.url ?? item.app })}>Open in {app?.name ?? item.app}</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
  )
}

export function NeedsYou({ title = "Needs you", limit = 5, onSeeAll }: { title?: string; limit?: number; onSeeAll?: () => void }) {
  const client = useClient()
  const { feed, apps, confirms, loaded, partial, connection } = useRemyState()
  const byApp = new Map(apps.map((a) => [a.slug, a]))
  const stale = apps.filter((a) => a.status !== "connected")
  const items = feed.filter((f) => f.kind !== "due")
  const count = items.length + confirms.length
  return (
    <Section
      title={title}
      action={
        <span className="flex items-center gap-1 text-[11.5px] text-muted-foreground">
          {loaded.feed && <span className="tabular"><NumberFlow value={count} /></span>}
          <Button size="icon-xs" variant="ghost" aria-label="Check apps again" className="rounded-full text-muted-foreground" onClick={() => client.refreshFeed()}><RotateCw /></Button>
        </span>
      }
    >
      <div className="space-y-2">
        <AnimatePresence initial={false} mode="popLayout">
          {confirms.map((c) => (
            <motion.div layout key={c.id} initial={{ opacity: 0, y: 6, filter: "blur(2px)" }} animate={{ opacity: 1, y: 0, filter: "blur(0px)" }} exit={{ opacity: 0, scale: 0.97, transition: { duration: 0.16 } }} transition={spring}>
              <ConfirmCard confirm={c} />
            </motion.div>
          ))}
        </AnimatePresence>
        {connection === "offline" ? (
          <Empty>Remy can't check your apps while it's offline.</Empty>
        ) : !loaded.feed ? (
          <div className="space-y-1.5">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-[62px] rounded-xl" />)}</div>
        ) : items.length === 0 && confirms.length === 0 ? (
          <Empty>You're all caught up. Nothing in {apps.filter((a) => a.status === "connected").map((a) => a.name).slice(0, 3).join(", ") || "your apps"} is waiting on you.</Empty>
        ) : (
          <motion.div layout className="-mx-2.5">
            <AnimatePresence initial={false}>
              {items.slice(0, limit).map((item) => (
                <motion.div layout key={item.id} initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: "auto" }} exit={{ opacity: 0, height: 0 }} transition={spring} className="overflow-hidden">
                  <FeedRow item={item} app={byApp.get(item.app)} />
                </motion.div>
              ))}
            </AnimatePresence>
            {items.length > limit && onSeeAll && <Button size="xs" variant="ghost" className="ml-2 rounded-full text-muted-foreground" onClick={onSeeAll}>{items.length - limit} more</Button>}
          </motion.div>
        )}
        {(partial.length > 0 || stale.length > 0) && (
          <div className="space-y-1 pt-1">
            {partial.map((slug) => <p key={slug} className="px-1 text-[11.5px] text-muted-foreground">{byApp.get(slug)?.name ?? slug} didn't answer in time. It'll show up on the next check.</p>)}
            {stale.map((a) => (
              <div key={a.slug} className="flex items-center gap-2 rounded-lg bg-muted/60 px-2.5 py-1.5 text-[12px]">
                <AppLogo src={a.logo} name={a.name} className="size-4" />
                <span className="flex-1 text-muted-foreground"><span className="font-medium text-foreground">{a.name}</span> needs you to sign in again.</span>
                <Button size="xs" variant="outline" className="h-6 rounded-full px-2.5" onClick={() => client.send({ type: "apps.connect", slug: a.slug }, `connect-${a.slug}`)}>Reconnect</Button>
              </div>
            ))}
          </div>
        )}
      </div>
    </Section>
  )
}

const popular = ["gmail", "googlecalendar", "slack", "notion", "linear", "github"]
const names: Record<string, string> = { gmail: "Gmail", googlecalendar: "Google Calendar", slack: "Slack", notion: "Notion", linear: "Linear", github: "GitHub" }

export function ConnectApps({ compact, onBrowse }: { compact?: boolean; onBrowse: () => void }) {
  const client = useClient()
  const { apps, errors } = useRemyState()
  const connected = new Set(apps.map((a) => a.slug))
  const left = popular.filter((slug) => !connected.has(slug))
  if (!left.length) return null
  return (
    <div className={cn("rounded-[14px] border bg-card", compact ? "p-3" : "p-4")}>
      <p className="text-[13.5px] font-medium">{compact ? "Connect more apps" : "Connect your apps so Remy can tell you what needs you"}</p>
      {!compact && <p className="mt-1 text-[12.5px] leading-[18px] text-muted-foreground">Mail you owe a reply, Slack mentions, reviews and invites show up here, and Remy can draft the reply. Nothing is sent without your yes.</p>}
      <div className="mt-3 flex flex-wrap gap-1.5">
        {left.map((slug) => (
          <Button key={slug} size="sm" variant="outline" className="h-8 gap-2 rounded-full pr-3 pl-1.5 active:scale-[0.97]" onClick={() => client.send({ type: "apps.connect", slug }, `connect-${slug}`)}>
            <AppLogo src={`https://logos.composio.dev/api/${slug}`} name={names[slug]} className="size-5 rounded-full" />
            {names[slug]}
          </Button>
        ))}
        <Button size="sm" variant="ghost" className="h-8 rounded-full text-muted-foreground" onClick={onBrowse}>Browse 1,000+ apps</Button>
      </div>
      {left.map((slug) => <InlineError key={slug} message={errors[`connect-${slug}`]} onDismiss={() => client.clearError(`connect-${slug}`)} />)}
    </div>
  )
}
