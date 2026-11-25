import { useState } from "react"
import { AnimatePresence, motion } from "motion/react"
import NumberFlow from "@number-flow/react"
import { ChevronDown, CloudOff, RotateCw } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { Textarea } from "@/components/ui/textarea"
import { Switch } from "@/components/ui/switch"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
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
  const act = (action: "reply" | "done" | "snooze" | "rsvp" | "mute", extra: { until?: number; answer?: "yes" | "no" | "maybe" } = {}) => client.send({ type: "feed.act", item: item.id, action, ...extra }, target)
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
        {item.why && <p className="mt-1 truncate text-[11.5px] text-faint"><span className="text-muted-foreground">Why it's here:</span> {item.why}</p>}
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
            {item.from && <DropdownMenuItem onSelect={() => { act("mute"); toast(`Muted ${item.from!.name}`, { description: "Their messages won't show in Needs you.", action: { label: "Undo", onClick: () => client.send({ type: "feed.unmute", app: item.app, sender: item.from!.id ?? item.from!.name }, target) } }) }}>Mute {item.from.name}</DropdownMenuItem>}
            <DropdownMenuItem onSelect={() => client.send({ type: "open", target: item.url ?? item.app })}>Open in {app?.name ?? item.app}</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
  )
}

function Drafts({ items, open, onOpenChange }: { items: FeedItem[]; open: boolean; onOpenChange: (open: boolean) => void }) {
  const client = useClient()
  const [text, setText] = useState<Record<string, string>>({})
  const [skip, setSkip] = useState<Record<string, boolean>>({})
  const chosen = items.filter((i) => !skip[i.id])
  const ready = chosen.every((i) => (text[i.id] ?? i.draft)?.trim())
  const send = () => {
    client.send({ type: "feed.send", replies: chosen.map((i) => ({ item: i.id, text: text[i.id] ?? i.draft! })) }, "drafts")
    onOpenChange(false)
    toast(`Sent ${chosen.length} ${chosen.length === 1 ? "reply" : "replies"}`, { description: chosen.map((i) => i.from?.name ?? i.app).join(", ") })
  }
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[80vh] overflow-y-auto sm:max-w-[520px]">
        <DialogHeader>
          <DialogTitle>Review drafts</DialogTitle>
          <DialogDescription>Remy wrote these from the thread. Edit any of them, untick the ones to leave, and nothing goes until you press Send.</DialogDescription>
        </DialogHeader>
        <ul className="space-y-3">
          {items.map((i) => (
            <li key={i.id} className={cn("rounded-xl border p-3 transition-opacity duration-150", skip[i.id] && "opacity-50")}>
              <div className="flex items-center gap-2 text-[12px]">
                <span className="min-w-0 flex-1 truncate"><span className="font-medium">{i.from?.name ?? i.app}</span> <span className="text-muted-foreground">· {i.title}</span></span>
                <label className="flex shrink-0 items-center gap-1.5 text-muted-foreground"><Switch size="sm" checked={!skip[i.id]} onCheckedChange={(on) => setSkip({ ...skip, [i.id]: !on })} aria-label={`Send the reply to ${i.from?.name ?? i.app}`} /> Send</label>
              </div>
              {i.draft === undefined && text[i.id] === undefined ? <Skeleton className="mt-2 h-16 rounded-md" /> : <Textarea value={text[i.id] ?? i.draft} disabled={skip[i.id]} onChange={(e) => setText({ ...text, [i.id]: e.target.value })} className="mt-2 min-h-16 text-[13px]" aria-label={`Reply to ${i.from?.name ?? i.app}`} />}
            </li>
          ))}
        </ul>
        <DialogFooter>
          <Button variant="ghost" className="rounded-full" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button className="rounded-full active:scale-[0.97]" disabled={!chosen.length || !ready} onClick={send}>Send {chosen.length} {chosen.length === 1 ? "reply" : "replies"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export function NeedsYou({ title = "Needs you", limit = 5, onSeeAll }: { title?: string; limit?: number; onSeeAll?: () => void }) {
  const client = useClient()
  const { feed, apps, confirms, loaded, partial, connection, errors } = useRemyState()
  const byApp = new Map(apps.map((a) => [a.slug, a]))
  const stale = apps.filter((a) => a.status !== "connected")
  const items = feed.filter((f) => f.kind !== "due")
  const count = items.length + confirms.length
  const drafts = items.filter((i) => (i.kind === "reply" || i.kind === "mention") && (i.app === "gmail" || i.app === "slack"))
  const [review, setReview] = useState(false)
  return (
    <Section
      title={title}
      action={
        <span className="flex items-center gap-1 text-[11.5px] text-muted-foreground">
          {drafts.length > 0 && <Button size="xs" variant="secondary" className="mr-1 h-6 rounded-full px-2.5 active:scale-[0.97]" onClick={() => { setReview(true); client.send({ type: "feed.draft", items: drafts.map((i) => i.id) }, "drafts") }}>Reply to {drafts.length}</Button>}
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
            {partial.map((slug) => (
              <div key={slug} className="flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-[12px] text-muted-foreground">
                <CloudOff className="size-3.5 shrink-0" />
                <span className="flex-1">Couldn't check <span className="font-medium text-foreground">{byApp.get(slug)?.name ?? slug}</span>, so anything new there is missing from this list.</span>
                <Button size="xs" variant="ghost" className="h-6 rounded-full px-2.5" onClick={() => client.refreshFeed()}>Try again</Button>
              </div>
            ))}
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
      <InlineError message={errors.drafts} onDismiss={() => client.clearError("drafts")} />
      <Drafts items={drafts} open={review} onOpenChange={setReview} />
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
        <Button size="sm" variant="ghost" className="h-8 rounded-full text-muted-foreground" onClick={onBrowse}>Browse all apps</Button>
      </div>
      {left.map((slug) => <InlineError key={slug} message={errors[`connect-${slug}`]} onDismiss={() => client.clearError(`connect-${slug}`)} />)}
    </div>
  )
}
