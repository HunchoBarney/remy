import { useState } from "react"
import { AnimatePresence, motion } from "motion/react"
import NumberFlow from "@number-flow/react"
import { CloudOff } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { Textarea } from "@/components/ui/textarea"
import { Switch } from "@/components/ui/switch"
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import type { ConnectedApp, FeedItem } from "@/bridge/types"
import { ago } from "@/lib/format"
import { clock } from "@/lib/clock"
import { cn } from "@/lib/utils"
import { spring, useClient, useRemyState } from "@/state"
import { AppLogo } from "./app-logo"
import { ConfirmCard, Empty, Section } from "./cards"
import { InlineError } from "./inline-error"
import { PressRow, RowActions } from "./press-row"
import { openDetail } from "@/lib/detail"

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
  const main = primary[item.kind]
  const name = app?.name ?? item.app
  return (
    <PressRow label={`${item.from?.name ?? name}: ${item.title}`} onPress={() => openDetail({ kind: "feed", id: item.id })}>
      <AppLogo src={app?.logo} name={name} className="mt-0.5" />
      <div className="min-w-0 flex-1">
        <p className="flex items-baseline gap-1.5 text-small text-muted-foreground">
          {item.from && <span className="truncate font-medium text-foreground">{item.from.name}</span>}
          <span className="shrink-0">{item.from?.handle ? `in ${item.from.handle}` : verb[item.kind]}</span>
          <span className="text-faint">·</span>
          <span className={cn("shrink-0 tabular", item.due_at && item.due_at - clock() < 24 * 3_600_000 && "text-coral")}>{item.due_at ? dueLabel(item.due_at) : ago(item.at, clock())}</span>
        </p>
        <p className="mt-0.5 truncate text-body font-medium">{item.title}</p>
        {item.snippet && <p className="truncate text-small text-muted-foreground">{item.snippet}</p>}
        <InlineError message={errors[target]} onDismiss={() => client.clearError(target)} />
      </div>
      {main && (
        <RowActions className="pt-0.5 opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-within:opacity-100">
          <Button
            size="xs"
            variant="secondary"
            className="rounded-full px-2.5"
            onClick={() => {
              if (main.action === "reply") return openDetail({ kind: "feed", id: item.id })
              if (main.action === "open") return client.send({ type: "open", target: item.url ?? item.app })
              client.send({ type: "feed.act", item: item.id, action: "rsvp", answer: "yes" }, target)
            }}
          >
            {main.action === "reply" ? "Reply" : main.label}
          </Button>
        </RowActions>
      )}
    </PressRow>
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
      <DialogContent aria-describedby={undefined} className="max-h-[80vh] overflow-y-auto sm:max-w-[520px]">
        <DialogHeader>
          <DialogTitle>Review drafts</DialogTitle>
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

export function NeedsYou({ title = "Needs you", limit = 5, onSeeAll, full }: { title?: string; limit?: number; onSeeAll?: () => void; full?: boolean }) {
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
        <span className="flex items-center gap-2 text-small text-muted-foreground">
          {drafts.length > 1 && <Button size="xs" variant="ghost" className="rounded-full text-muted-foreground" onClick={() => { setReview(true); client.send({ type: "feed.draft", items: drafts.map((i) => i.id) }, "drafts") }}>Draft all {drafts.length}</Button>}
          {loaded.feed && count > 0 && <span className="tabular"><NumberFlow value={count} /></span>}
        </span>
      }
    >
      <div className="space-y-2">
        <AnimatePresence initial={false} mode="popLayout">
          {confirms.map((c) => (
            <motion.div layout key={c.id} className="px-3" initial={{ opacity: 0, y: 6, filter: "blur(2px)" }} animate={{ opacity: 1, y: 0, filter: "blur(0px)" }} exit={{ opacity: 0, scale: 0.97, transition: { duration: 0.16 } }} transition={spring}>
              <ConfirmCard confirm={c} />
            </motion.div>
          ))}
        </AnimatePresence>
        {connection === "offline" ? (
          <Empty>Offline</Empty>
        ) : !loaded.feed ? (
          <div className="space-y-1 px-3">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-[62px] rounded-row" />)}</div>
        ) : items.length === 0 && confirms.length === 0 ? (
          <Empty>Nothing is waiting on you</Empty>
        ) : (
          <motion.div layout>
            <AnimatePresence initial={false}>
              {items.slice(0, limit).map((item) => (
                <motion.div layout key={item.id} initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: "auto" }} exit={{ opacity: 0, height: 0 }} transition={spring} className="overflow-hidden">
                  <FeedRow item={item} app={byApp.get(item.app)} />
                </motion.div>
              ))}
            </AnimatePresence>
            {items.length > limit && onSeeAll && <Button size="xs" variant="ghost" className="ml-1.5 rounded-full text-muted-foreground" onClick={onSeeAll}>{items.length - limit} more in Inbox</Button>}
          </motion.div>
        )}
        {full && (partial.length > 0 || stale.length > 0) && (
          <div className="space-y-1 pt-1">
            {partial.map((slug) => (
              <div key={slug} className="flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-[12px] text-muted-foreground">
                <CloudOff className="size-3.5 shrink-0" />
                <span className="flex-1">Couldn't check <span className="font-medium text-foreground">{byApp.get(slug)?.name ?? slug}</span></span>
                <Button size="xs" variant="ghost" className="h-6 rounded-full px-2.5" onClick={() => client.refreshFeed()}>Try again</Button>
              </div>
            ))}
            {stale.map((a) => (
              <div key={a.slug} className="flex items-center gap-2 rounded-lg bg-muted/60 px-2.5 py-1.5 text-[12px]">
                <AppLogo src={a.logo} name={a.name} className="size-4" />
                <span className="flex-1 text-muted-foreground"><span className="font-medium text-foreground">{a.name}</span> signed out</span>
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
      <p className="text-[13.5px] font-medium">{compact ? "Connect more apps" : "Connect your apps"}</p>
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
