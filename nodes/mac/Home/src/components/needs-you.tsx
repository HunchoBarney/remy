import { useEffect, useState } from "react"
import { tinykeys } from "tinykeys"
import { AnimatePresence, motion } from "motion/react"
import NumberFlow from "@number-flow/react"
import { CloudOff } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { Textarea } from "@/components/ui/textarea"
import { Switch } from "@/components/ui/switch"
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import type { FeedItem } from "@/bridge/types"
import { DRAFT_BATCH } from "@/bridge/client"
import { clock } from "@/lib/clock"
import { cn } from "@/lib/utils"
import { spring, useClient, useRemyState } from "@/state"
import { AppLogo } from "./app-logo"
import { ConfirmCard, Empty, Section } from "./cards"
import { asked, Bundle, draftable, FeedCard, FeedRow, Line } from "./needs-row"
import { InlineError } from "./inline-error"
import { openDetail } from "@/lib/detail"

function Drafts({ items, onClose }: { items: FeedItem[]; onClose: () => void }) {
  const client = useClient()
  const { errors, writing, replyEdits } = useRemyState()
  const [skip, setSkip] = useState<Record<string, boolean>>({})
  const drafting = writing["bulk-draft"]
  const sending = writing["bulk-send"]
  const chosen = items.filter((i) => !skip[i.id] && !i.maybe_sent)
  const draftText = (i: FeedItem) => replyEdits[i.id] ?? i.draft ?? ""
  const ready = chosen.every((i) => draftText(i).trim())
  const send = async () => {
    const result = await client.sendReplies(chosen.map((i) => ({ item: i.id, text: draftText(i).trim() })), "bulk-send")
    if (result && chosen.every((i) => result.sent?.includes(i.id))) onClose()
  }
  return (
    <Dialog open onOpenChange={(open) => { if (!open && !sending) onClose() }}>
      <DialogContent aria-describedby={undefined} className="max-h-[80vh] overflow-y-auto sm:max-w-[520px]">
        <DialogHeader>
          <DialogTitle>Review drafts</DialogTitle>
        </DialogHeader>
        <ul className="space-y-3">
          {items.map((i) => {
            const mayHaveSent = i.maybe_sent
            return (
            <li key={i.id} className={cn("rounded-xl border p-3 transition-opacity duration-150", skip[i.id] && "opacity-50")}>
              <div className="flex items-center gap-2 text-[12px]">
                <span className="min-w-0 flex-1 truncate"><span className="font-medium">{i.from?.name ?? i.app}</span> <span className="text-muted-foreground">· {i.title}</span></span>
                <label className="flex shrink-0 items-center gap-1.5 text-muted-foreground"><Switch size="sm" disabled={sending || mayHaveSent} checked={!skip[i.id] && !mayHaveSent} onCheckedChange={(on) => setSkip({ ...skip, [i.id]: !on })} aria-label={`Send the reply to ${i.from?.name ?? i.app}`} /> Send</label>
              </div>
              {drafting && replyEdits[i.id] === undefined && !i.draft ? <Skeleton className="mt-2 h-16 rounded-md" /> : <Textarea value={draftText(i)} disabled={skip[i.id] || sending || mayHaveSent} onChange={(e) => client.setReplyDraft(i.id, e.target.value)} className="mt-2 min-h-16 text-[13px]" aria-label={`Reply to ${i.from?.name ?? i.app}`} placeholder="Write a reply" />}
              {mayHaveSent && <p className="mt-2 text-small text-muted-foreground">Check the app before sending again.</p>}
            </li>
            )
          })}
        </ul>
        <InlineError message={errors["bulk-send"] ?? errors["bulk-draft"]} />
        <DialogFooter>
          <Button variant="ghost" className="rounded-full" disabled={sending} onClick={onClose}>Cancel</Button>
          <Button className="rounded-full active:scale-[0.97]" disabled={!chosen.length || !ready || sending || drafting} onClick={send}>{sending ? "Sending…" : `Send ${chosen.length} ${chosen.length === 1 ? "reply" : "replies"}`}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** J and K move, R replies, E marks done, H snoozes until tomorrow. Typing, dialogs and menus keep their keys. */
function useTriageKeys(on: boolean) {
  const client = useClient()
  useEffect(() => {
    if (!on) return
    const busy = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement
      return e.metaKey || e.ctrlKey || e.altKey || t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || Boolean(document.querySelector("[role=dialog],[role=menu]"))
    }
    const all = () => [...document.querySelectorAll<HTMLElement>("[data-item]")]
    const current = () => (document.activeElement as HTMLElement | null)?.closest<HTMLElement>("[data-item]") ?? null
    const focus = (el?: HTMLElement) => el?.querySelector<HTMLElement>("[role=button]")?.focus()
    const move = (by: number) => (e: KeyboardEvent) => {
      if (busy(e)) return
      e.preventDefault()
      const rows = all()
      const i = rows.indexOf(current()!)
      focus(rows[i < 0 ? 0 : Math.max(0, Math.min(rows.length - 1, i + by))])
    }
    const onRow = (run: (id: string) => void, leaves = false) => (e: KeyboardEvent) => {
      const row = current()
      if (busy(e) || !row?.dataset.item) return
      e.preventDefault()
      const rows = all()
      const next = rows[rows.indexOf(row) + 1] ?? rows[rows.indexOf(row) - 1]
      run(row.dataset.item)
      if (leaves) setTimeout(() => focus(next), 0)
    }
    const tomorrow = () => { const t = new Date(clock()); t.setDate(t.getDate() + 1); t.setHours(9, 0, 0, 0); return t.getTime() }
    return tinykeys(window, {
      j: move(1),
      k: move(-1),
      r: onRow((id) => openDetail({ kind: "feed", id })),
      e: onRow((id) => { void client.write({ type: "feed.act", item: id, action: "done" }, `feed-${id}`, "feed").then((result) => { if (result) toast("Cleared from Inbox") }) }, true),
      h: onRow((id) => { void client.write({ type: "feed.act", item: id, action: "snooze", until: tomorrow() }, `feed-${id}`, "feed").then((result) => { if (result) toast("Snoozed until tomorrow 9 AM") }) }, true),
    })
  }, [on, client])
}

const theirs = (f: FeedItem) => f.kind === "waiting" || f.kind === "promised"

export function NeedsYou({ title = "Needs you", limit = 5, onSeeAll, onConnect, full, cards }: { title?: string; limit?: number; onSeeAll?: () => void; onConnect?: () => void; full?: boolean; cards?: boolean }) {
  const client = useClient()
  const { feed, apps, confirms, loaded, partial, connection, errors, writing, replyEdits } = useRemyState()
  const byApp = new Map(apps.map((a) => [a.slug, a]))
  const stale = apps.filter((a) => a.status !== "connected")
  const [tab, setTab] = useState<"you" | "waiting">("you")
  const ranked = feed.filter((f) => full || (f.kind !== "due" && f.kind !== "invite")).sort((a, b) => (a.rank ?? 50) - (b.rank ?? 50) || b.at - a.at)
  const waiting = ranked.filter(theirs)
  const items = tab === "waiting" && waiting.length ? waiting : ranked.filter((f) => !theirs(f))
  const bundle = items.filter((f) => f.bundle)
  const main = items.filter((f) => !f.bundle)
  const top = cards ? main.slice(0, 2) : []
  const rows = main.slice(top.length, limit)
  const count = ranked.filter((f) => !theirs(f)).length + confirms.length
  const empty = items.length === 0 && confirms.length === 0
  const checkingApps = Boolean(onConnect) && empty && !loaded.apps
  const drafts = ranked.filter((i) => (i.kind === "reply" || i.kind === "mention") && draftable(i) && !i.maybe_sent)
  const [review, setReview] = useState<string[] | null>(null)
  const unasked = top.filter((i) => draftable(i) && i.reply_expected !== null && i.draft === undefined && replyEdits[i.id] === undefined && !i.maybe_sent && !asked.has(i.id)).map((i) => i.id)
  useEffect(() => {
    if (!unasked.length || writing["auto-drafts"] || connection !== "online") return
    unasked.forEach((id) => asked.add(id))
    void client.write({ type: "feed.draft", items: unasked }, "auto-drafts", "feed")
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, connection, writing["auto-drafts"], unasked.join()])
  const draftAll = () => {
    if (review || !drafts.length) return
    const batch = drafts.slice(0, DRAFT_BATCH)
    setReview(batch.map((i) => i.id))
    const missing = batch.filter((i) => !i.draft && replyEdits[i.id] === undefined).map((i) => i.id)
    if (missing.length) void client.write({ type: "feed.draft", items: missing, explicit: true }, "bulk-draft", "feed")
  }
  useTriageKeys(Boolean(cards))
  useEffect(() => {
    const open = () => draftAll()
    window.addEventListener("remy:draft-all", open)
    return () => window.removeEventListener("remy:draft-all", open)
  })
  const enter = { initial: { opacity: 0, height: 0 }, animate: { opacity: 1, height: "auto" }, exit: { opacity: 0, height: 0 }, transition: spring, className: "overflow-hidden" } as const
  return (
    <Section
      title={title}
      action={
        <span className="flex items-center gap-2 text-small text-muted-foreground">
          {tab === "you" && drafts.length > 1 && <Button size="xs" variant="ghost" className="rounded-full text-muted-foreground" onClick={draftAll}>Draft {Math.min(DRAFT_BATCH, drafts.length)} replies</Button>}
          {loaded.feed && waiting.length > 0 ? (
            <ToggleGroup type="single" size="sm" spacing={0} value={tab} onValueChange={(v) => v && setTab(v as "you" | "waiting")} variant="outline" aria-label="Direction">
              <ToggleGroupItem value="you" className="h-6 gap-1.5 px-2.5 text-[12px]">For you <span className="tabular opacity-60"><NumberFlow value={count} /></span></ToggleGroupItem>
              <ToggleGroupItem value="waiting" className="h-6 gap-1.5 px-2.5 text-[12px]">Waiting on <span className="tabular opacity-60"><NumberFlow value={waiting.length} /></span></ToggleGroupItem>
            </ToggleGroup>
          ) : loaded.feed && count > 0 && <span className="tabular"><NumberFlow value={count} /></span>}
        </span>
      }
    >
      <div className="space-y-2">
        {tab === "you" && (
          <AnimatePresence initial={false} mode="popLayout">
            {confirms.map((c) => (
              <motion.div layout key={c.id} className="px-3" initial={{ opacity: 0, y: 6, filter: "blur(2px)" }} animate={{ opacity: 1, y: 0, filter: "blur(0px)" }} exit={{ opacity: 0, scale: 0.97, transition: { duration: 0.16 } }} transition={spring}>
                <ConfirmCard confirm={c} />
              </motion.div>
            ))}
          </AnimatePresence>
        )}
        {connection === "offline" && empty ? (
          <Empty>Offline</Empty>
        ) : !loaded.feed || checkingApps ? (
          !errors["load-feed"] && !(checkingApps && errors["load-apps"]) && <div className="space-y-1 px-3">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-[62px] rounded-row" />)}</div>
        ) : empty ? (
          tab === "you" && onConnect && apps.length === 0 ? (
            <div className="flex flex-col items-start gap-2 px-3 py-3">
              <p className="text-small text-muted-foreground">No connected apps</p>
              <Button size="xs" variant="outline" className="rounded-full" onClick={onConnect}>Connect an app</Button>
            </div>
          ) : <Empty>{tab === "waiting" ? "Nothing waiting on others" : "Nothing is waiting on you"}</Empty>
        ) : (
          <div>
            {top.length > 0 && (
              <motion.div layout className="mb-1 grid grid-cols-1 gap-2 px-3 @[360px]/home:grid-cols-2">
                <AnimatePresence initial={false} mode="popLayout">
                  {top.map((item) => (
                    <motion.div layout key={item.id} data-item={item.id} initial={{ opacity: 0, scale: 0.98 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.98 }} transition={spring}>
                      <FeedCard item={item} app={byApp.get(item.app)} />
                    </motion.div>
                  ))}
                </AnimatePresence>
              </motion.div>
            )}
            <AnimatePresence initial={false}>
              {rows.map((item) => (
                <motion.div layout key={item.id} data-item={item.id} {...enter}>
                  {cards ? <Line item={item} app={byApp.get(item.app)} /> : <FeedRow item={item} app={byApp.get(item.app)} />}
                </motion.div>
              ))}
            </AnimatePresence>
            {bundle.length > 0 && <Bundle items={bundle} byApp={byApp} />}
            {main.length > limit && onSeeAll && <Button size="xs" variant="ghost" className="ml-1.5 rounded-full text-muted-foreground" onClick={onSeeAll}>{main.length - limit} more in Inbox</Button>}
          </div>
        )}
        {connection !== "offline" && <InlineError message={errors["load-feed"]} onRetry={() => client.refreshFeed()} />}
        {connection !== "offline" && checkingApps && <InlineError message={errors["load-apps"]} onRetry={() => client.loadApps()} />}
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
                <span className="flex-1 text-muted-foreground"><span className="font-medium text-foreground">{a.name}</span> signed you out, so Remy can't check it</span>
                <Button size="xs" variant="outline" className="h-6 rounded-full px-2.5" onClick={() => client.send({ type: "apps.connect", slug: a.slug }, `connect-${a.slug}`)}>Reconnect</Button>
              </div>
            ))}
          </div>
        )}
      </div>
      <InlineError message={errors.drafts} onDismiss={() => client.clearError("drafts")} />
      {review && <Drafts items={review.flatMap((id) => feed.filter((row) => row.id === id && draftable(row)))} onClose={() => setReview(null)} />}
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
