import { type MouseEvent, type ReactNode, useEffect, useState } from "react"
import { tinykeys } from "tinykeys"
import { AnimatePresence, motion } from "motion/react"
import NumberFlow from "@number-flow/react"
import { ChevronRight, CloudOff, Mail, Paperclip } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { Textarea } from "@/components/ui/textarea"
import { TextShimmer } from "@/components/ui/text-shimmer"
import { Switch } from "@/components/ui/switch"
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import type { ConnectedApp, FeedItem, Settings } from "@/bridge/types"
import { DRAFT_BATCH, type RemyState } from "@/bridge/client"
import { ago } from "@/lib/format"
import { clock } from "@/lib/clock"
import { inboxItems, reviewMail } from "@/lib/inbox"
import { cn } from "@/lib/utils"
import { spring, useClient, useRemyState } from "@/state"
import { AppLogo } from "./app-logo"
import { ConfirmCard, Empty, Section, ShowMore } from "./cards"
import { InlineError } from "./inline-error"
import { emptyReason } from "./connection-notice"
import { accountRows, issues } from "@/bridge/connections"
import { PressRow, RowActions } from "./press-row"
import { openDetail } from "@/lib/detail"
import { logoOf, PersonAvatar } from "./person"
import { appName } from "./evidence"
import { AddToDo, asksForAToDo } from "./add-todo"
import { homeCache } from "@/lib/home-cache"

const verb: Record<FeedItem["kind"], string> = { reply: "Waiting on your reply", mention: "Mentioned you", review: "Review requested", assigned: "Assigned to you", due: "Due", invite: "Invite", waiting: "No reply yet", promised: "You said you would" }
const primary: Partial<Record<FeedItem["kind"], { label: string; action: "reply" | "rsvp" | "open" }>> = {
  reply: { label: "Reply", action: "reply" },
  mention: { label: "Reply", action: "reply" },
  waiting: { label: "Nudge", action: "reply" },
  promised: { label: "Draft", action: "reply" },
  invite: { label: "Accept", action: "rsvp" },
  review: { label: "Open", action: "open" },
  due: { label: "Open", action: "open" },
  assigned: { label: "Open", action: "open" },
}

const mainAction = (item: FeedItem) => reviewMail(item) ? { label: "Review", action: "reply" as const } : primary[item.kind]

function dueLabel(ms: number) {
  const hours = Math.round((ms - clock()) / 3_600_000)
  if (hours < 1) return "due now"
  if (hours < 20) return `due in ${hours} h`
  return `due ${new Date(ms).toLocaleDateString("en-US", { weekday: "short" })}`
}

function when(item: FeedItem) {
  if (item.chip) return item.chip
  return item.due_at ? dueLabel(item.due_at) : ago(item.at, clock())
}
const urgent = (item: FeedItem) => Boolean(item.due_at && item.due_at - clock() < 24 * 3_600_000)

function act(client: ReturnType<typeof useClient>, item: FeedItem, main: NonNullable<(typeof primary)[FeedItem["kind"]]>) {
  if (main.action === "reply") return openDetail({ kind: "feed", id: item.id })
  if (main.action === "open") return client.send({ type: "open", target: item.url ?? item.app })
  client.send({ type: "feed.act", item: item.id, action: "rsvp", answer: "yes" }, `feed-${item.id}`)
}

/** One line per item: who, what, and the evidence for its rank. */
function Line({ item, app }: { item: FeedItem; app?: ConnectedApp }) {
  const client = useClient()
  const main = mainAction(item)
  const name = app?.name ?? item.app
  return (
    <PressRow label={`${item.from?.name ?? name}: ${item.title}`} detail={{ kind: "feed", id: item.id }} className="items-center py-1">
      {item.from ? <PersonAvatar person={item.from} app={item.app} size="sm" /> : <span className="grid size-6 shrink-0 place-items-center"><AppLogo src={app?.logo ?? logoOf(item.app)} name={name} className="size-4" /></span>}
      <p className="flex min-w-0 flex-1 items-baseline gap-2 text-body">
        <span className="max-w-[40%] shrink-0 truncate font-medium">{item.from?.name ?? name}</span>
        <span className="truncate text-muted-foreground">{item.title}</span>
      </p>
      <span className={cn("shrink-0 text-small tabular", urgent(item) || item.kind === "waiting" ? "text-coral" : "text-faint")}>{when(item)}</span>
      {(main || asksForAToDo(item)) && (
        <RowActions className="-my-1 w-0 overflow-hidden opacity-0 transition-opacity duration-150 group-hover:w-auto group-hover:opacity-100 group-focus-within:w-auto group-focus-within:opacity-100">
          {asksForAToDo(item) && <AddToDo item={item} look="icon" />}
          {main && <Button data-live={main.action !== "rsvp" || undefined} size="xs" variant="secondary" className="rounded-full px-2.5" onClick={() => act(client, item, main)}>{main.label}</Button>}
        </RowActions>
      )}
    </PressRow>
  )
}

/** Low-value items folded into one row; open it to see them. */
function Bundle({ items, byApp }: { items: FeedItem[]; byApp: Map<string, ConnectedApp> }) {
  const apps = [...new Set(items.map((i) => i.app))]
  return (
    <Collapsible>
      <CollapsibleTrigger asChild>
        <button data-live className="group/b flex w-full items-center gap-3 rounded-[10px] px-3 py-1 text-left outline-none transition-colors duration-150 hover:bg-muted/70 focus-visible:ring-2 focus-visible:ring-ring/50">
          <span className="flex shrink-0 gap-1">{apps.slice(0, 3).map((a) => <AppLogo key={a} src={byApp.get(a)?.logo ?? logoOf(a)} name={a} className="size-4 rounded-[4px]" />)}</span>
          <span className="min-w-0 flex-1 truncate text-body text-muted-foreground"><span className="font-medium text-foreground tabular">{items.length} updates</span> · {apps.map((a) => byApp.get(a)?.name ?? appName(a).replace(/^./, (c) => c.toUpperCase())).join(", ")}</span>
          <ChevronRight className="size-3.5 shrink-0 text-faint transition-transform duration-200 group-data-[state=open]/b:rotate-90" />
        </button>
      </CollapsibleTrigger>
      <CollapsibleContent className="overflow-hidden data-[state=closed]:animate-collapsible-up data-[state=open]:animate-collapsible-down">
        <div className="pl-4">{items.map((i) => <Line key={i.id} item={i} app={byApp.get(i.app)} />)}</div>
      </CollapsibleContent>
    </Collapsible>
  )
}

export function FeedRow({ item, app, stream }: { item: FeedItem; app?: ConnectedApp; stream?: boolean }) {
  const client = useClient()
  const { errors, replyEdits } = useRemyState()
  const draft = stream && draftable(item) && !item.maybe_sent && (replyEdits[item.id] ?? item.draft)?.trim()
  const target = `feed-${item.id}`
  const main = mainAction(item)
  const name = app?.name ?? item.app
  const said = item.app === "slack" && item.kind === "mention" && /^#|^Direct message$/.test(item.title) ? item.snippet : undefined
  const handle = item.from?.handle ?? ""
  const where = reviewMail(item) ? "For review" : said ? item.title.replace(/^#/, "in #") : /^#|^DM$/.test(handle) ? `in ${handle}` : verb[item.kind]
  return (
    <PressRow label={`${item.from?.name ?? name}: ${item.title}`} detail={{ kind: "feed", id: item.id }}>
      {item.from ? <PersonAvatar person={item.from} app={item.app} className="mt-0.5" /> : <span className="mt-0.5 grid size-8 shrink-0 place-items-center rounded-full bg-muted"><AppLogo src={app?.logo} name={name} className="size-4" /></span>}
      <div className="min-w-0 flex-1">
        <p className="flex items-baseline gap-1.5 text-small text-muted-foreground">
          {item.from && <span className="truncate font-medium text-foreground">{item.from.name}</span>}
          <span className="shrink-0">{where}</span>
          <span className="text-faint">·</span>
          <span className={cn("shrink-0 tabular", urgent(item) && "text-coral")}>{when(item)}</span>
        </p>
        <p className="mt-0.5 truncate text-body font-medium">{said ?? item.title}</p>
        {draft ? <p className="truncate text-small text-muted-foreground"><span className="font-medium">↳ Draft</span> {draft}</p> :
          !said && (item.ask ?? item.snippet) && <p className="truncate text-small text-muted-foreground">{item.ask ?? item.snippet}</p>}
        <InlineError message={errors[target]} onDismiss={() => client.clearError(target)} />
      </div>
      {(main || asksForAToDo(item)) && (
        <RowActions className="pt-0.5 opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-within:opacity-100">
          {asksForAToDo(item) && <AddToDo item={item} look="icon" />}
          {main && (
            <Button
              data-live={main.action !== "rsvp" || undefined}
              size="xs"
              variant="secondary"
              className="rounded-full px-2.5"
              onClick={() => act(client, item, main)}
            >
              {draft || (stream && item.kind === "waiting") ? "Review" : main.label}
            </Button>
          )}
        </RowActions>
      )}
    </PressRow>
  )
}

const replies = new Set<FeedItem["kind"]>(["reply", "mention", "waiting", "promised"])
/** The brain drafts replies for Gmail and Slack items (feed.draft), so only those get one on their card. */
const draftable = (item: FeedItem) => !reviewMail(item) && item.reply_expected !== false && replies.has(item.kind) && (item.app === "gmail" || item.app === "slack")
/** Items Home has asked to draft this session; the brain keeps a draft for 7 days, so each is asked for once. */
const askedFor = homeCache(() => new Set<string>())
const tomorrowAt9 = () => { const t = new Date(clock()); t.setDate(t.getDate() + 1); t.setHours(9, 0, 0, 0); return t.getTime() }

/** Remy's reply, ready on the card: Send it, change it, or leave it for tomorrow. */
function ReadyReply({ item, name }: { item: FeedItem; name: string }) {
  const client = useClient()
  const { errors, writing, replyEdits, stale } = useRemyState()
  const to = item.from?.name ?? name
  const target = `feed-${item.id}`
  const drafting = item.draft === undefined && askedFor(client).has(item.id) && writing["auto-drafts"]
  const draft = replyEdits[item.id] ?? item.draft
  const send = () => {
    if (draft?.trim()) void client.sendReplies([{ item: item.id, text: draft.trim() }], target)
  }
  const later = async () => {
    if (await client.write({ type: "feed.act", item: item.id, action: "snooze", until: tomorrowAt9() }, target, "feed")) toast("Snoozed until tomorrow 9 AM")
  }
  const edit = (caret = draft?.length) => openDetail({ kind: "feed", id: item.id, caret })
  const editAt = (e: MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation()
    const at = document.caretRangeFromPoint?.(e.clientX, e.clientY)
    edit(at && e.currentTarget.contains(at.startContainer) && at.startContainer.nodeType === Node.TEXT_NODE ? at.startOffset : undefined)
  }
  return (
    <>
      {draft === undefined ? (
        drafting && (
          <div className="mt-2 w-full rounded-lg bg-muted/60 px-2.5 py-1.5" aria-live="polite">
            <TextShimmer as="p" duration={1.6} className="text-small">Drafting…</TextShimmer>
          </div>
        )
      ) : (
        <button data-live onClick={editAt} aria-label={`Edit the draft to ${to}: ${draft}`} className="mt-2 w-full cursor-text rounded-lg bg-muted/60 px-2.5 py-1.5 text-left text-small text-foreground/85 outline-none transition-colors duration-150 hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50">
          <span className="line-clamp-2">{draft}</span>
        </button>
      )}
      <div className="mt-auto flex w-full justify-end pt-2">
        <RowActions>
          {asksForAToDo(item) && <AddToDo item={item} look="short" />}
          <Button size="xs" variant="ghost" className="rounded-full px-2 text-muted-foreground aria-disabled:opacity-50" disabled={writing[target]} aria-disabled={stale.feed !== undefined} onClick={later}>Not now</Button>
          {(draft === undefined && !drafting) || item.maybe_sent ? (
            <Button data-live size="xs" variant="pill" className="rounded-full px-2.5" onClick={() => openDetail({ kind: "feed", id: item.id })}>Reply</Button>
          ) : (
            <>
              <Button data-live size="xs" variant="pill" className="rounded-full px-2.5" disabled={drafting} onClick={() => edit()}>Edit</Button>
              <Button size="xs" className="rounded-full px-3 active:scale-[0.97]" disabled={stale.feed !== undefined || drafting || writing[target] || !draft?.trim()} onClick={send}>{writing[target] ? "Sending…" : "Send"}</Button>
            </>
          )}
        </RowActions>
      </div>
      <InlineError message={errors[target]} onDismiss={() => client.clearError(target)} />
    </>
  )
}

/** Home's Needs you: a card per item, with the message itself and its attachment. A reply comes drafted. */
function FeedCard({ item, app }: { item: FeedItem; app?: ConnectedApp }) {
  const client = useClient()
  const main = mainAction(item)
  const name = app?.name ?? item.app
  const file = item.files?.[0]
  if (draftable(item)) {
    return (
      <PressRow label={`${item.from?.name ?? name}: ${item.title}`} detail={{ kind: "feed", id: item.id }} className="h-full flex-col gap-0 border bg-card p-2.5 shadow-[0_1px_2px_rgb(0_0_0/0.04)] hover:border-[var(--border-strong)] hover:bg-card">
        <div className="flex w-full items-center gap-2">
          {item.from ? <PersonAvatar person={item.from} app={item.app} size="sm" /> : <AppLogo src={app?.logo} name={name} className="size-5" />}
          <span className="min-w-0 flex-1 truncate text-small font-medium">{item.from?.name ?? name}</span>
          {file && <Paperclip className="size-3 shrink-0 text-faint" aria-label={file.name} />}
          <span className={cn("shrink-0 text-small tabular", urgent(item) || item.kind === "waiting" ? "text-coral" : "text-faint")}>{when(item)}</span>
        </div>
        <p className="mt-2 line-clamp-1 w-full text-body font-medium">{item.title}</p>
        <ReadyReply item={item} name={name} />
      </PressRow>
    )
  }
  return (
    <PressRow label={`${item.from?.name ?? name}: ${item.title}`} detail={{ kind: "feed", id: item.id }} className="h-full flex-col gap-0 border bg-card p-2.5 shadow-[0_1px_2px_rgb(0_0_0/0.04)] hover:border-[var(--border-strong)] hover:bg-card">
      <div className="flex w-full items-center gap-2">
        {item.from ? <PersonAvatar person={item.from} app={item.app} size="sm" /> : <AppLogo src={app?.logo} name={name} className="size-5" />}
        <span className="min-w-0 flex-1 truncate text-small font-medium">{item.from?.name ?? name}</span>
        <span className={cn("shrink-0 text-small tabular", urgent(item) ? "text-coral" : "text-faint")}>{when(item)}</span>
      </div>
      <p className="mt-2 line-clamp-1 w-full text-body font-medium">{item.title}</p>
      {item.snippet && <p className="mt-0.5 line-clamp-1 w-full text-small text-muted-foreground">{item.snippet}</p>}
      <div className="mt-auto flex w-full items-center gap-2 pt-2">
        {file && <span className="flex min-w-0 items-center gap-1.5 rounded-md bg-muted px-1.5 py-0.5 text-meta text-muted-foreground"><Paperclip className="size-3 shrink-0" /><span className="truncate">{file.name}</span></span>}
        {(main || asksForAToDo(item)) && (
          <RowActions className="ml-auto">
            {asksForAToDo(item) && <AddToDo item={item} />}
            {main && <Button data-live={main.action !== "rsvp" || undefined} size="xs" variant="secondary" className="rounded-full px-2.5" onClick={() => act(client, item, main)}>{main.label}</Button>}
          </RowActions>
        )}
      </div>
    </PressRow>
  )
}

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
    const all = () => [...document.querySelectorAll<HTMLElement>("[data-item]")].filter(row => !row.closest("[inert]"))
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

const ranked = (feed: FeedItem[]) => [...feed].sort((a, b) => (a.rank ?? 50) - (b.rank ?? 50) || b.at - a.at)

/** The items Home's Needs you shows before "Show more". */
export const topNeeds = (state: RemyState, limit: number) => ranked(inboxItems(state).feed.filter((f) => !theirs(f) && !f.bundle)).slice(0, limit)

export function Approvals() {
  const { confirms } = useRemyState()
  return (
    <AnimatePresence initial={false} mode="popLayout">
      {confirms.map((c) => (
        <motion.div layout key={c.id} className="px-3" initial={{ opacity: 0, y: 6, filter: "blur(2px)" }} animate={{ opacity: 1, y: 0, filter: "blur(0px)" }} exit={{ opacity: 0, scale: 0.97, transition: { duration: 0.16 } }} transition={spring}>
          <ConfirmCard confirm={c} />
        </motion.div>
      ))}
    </AnimatePresence>
  )
}

type NeedsYouProps = { title?: string; limit?: number; onMore?: (open: boolean) => void; onSeeAll?: () => void; onConnect?: () => void; full?: boolean; cards?: boolean; stream?: boolean; decisions?: ReactNode }

export function NeedsYou(props: NeedsYouProps) {
  const { updates } = useRemyState()
  return (
    <>
      <ActionQueue {...props} />
      {updates.length > 0 && (
        <Section title="Updates">
          <ul className="space-y-1 px-3">
            {updates.map((summary) => (
              <li key={summary} className="flex items-start gap-2 py-1 text-body">
                <Mail aria-label="Gmail" className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                <span className="min-w-0 wrap-anywhere">{summary}</span>
              </li>
            ))}
          </ul>
        </Section>
      )}
    </>
  )
}

function ActionQueue({ title = "Needs you", limit = 5, onMore, onSeeAll, onConnect, full, cards, stream, decisions }: NeedsYouProps) {
  const client = useClient()
  const state = useRemyState()
  const { apps, confirms, loaded, connection, errors, writing, replyEdits, paused, stale, reading } = state
  const { feed, count: inboxCount } = inboxItems(state)
  const incomplete = issues(state)
  const checked = apps.length > 0 && accountRows(state).every(row => row.healthy)
  const byApp = new Map(apps.map((a) => [a.slug, a]))
  const [tab, setTab] = useState<"you" | "waiting">("you")
  const [more, setMore] = useState(false)
  const all = ranked(feed.filter((f) => full || !(stream && theirs(f))))
  const waiting = all.filter(theirs)
  const forYou = all.filter((f) => !theirs(f))
  const items = tab === "waiting" && waiting.length ? waiting : forYou
  useEffect(() => {
    if (!waiting.length) setTab("you")
  }, [waiting.length])
  const bundle = items.filter((f) => f.bundle)
  const main = items.filter((f) => !f.bundle)
  const top = cards ? main.slice(0, 2) : []
  const rows = main.slice(top.length, more ? main.length : limit)
  const count = all.filter((f) => !theirs(f) && !f.bundle && f.reply_expected !== false).length
  const empty = items.length === 0 && confirms.length === 0
  const checkingApps = empty && !loaded.apps
  const drafts = all.filter((i) => (i.kind === "reply" || i.kind === "mention") && draftable(i) && !i.maybe_sent)
  const [review, setReview] = useState<string[] | null>(null)
  const current = stale.feed === undefined && stale.apps === undefined
  const candidates = !current ? [] : stream ? main.slice(0, Math.min(2, limit)) : top
  const unasked = candidates.filter((i) => draftable(i) && i.reply_expected !== null && i.draft === undefined && replyEdits[i.id] === undefined && !i.maybe_sent && !askedFor(client).has(i.id)).map((i) => i.id)
  useEffect(() => {
    if (!unasked.length || writing["auto-drafts"] || connection !== "online") return
    const asked = askedFor(client)
    unasked.forEach((id) => asked.add(id))
    void client.write({ type: "feed.draft", items: unasked }, "auto-drafts", "feed")
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, connection, stale.feed, writing["auto-drafts"], unasked.join()])
  const draftAll = () => {
    if (!current || review || !drafts.length) return
    const batch = drafts.slice(0, DRAFT_BATCH)
    setReview(batch.map((i) => i.id))
    const missing = batch.filter((i) => !i.draft && replyEdits[i.id] === undefined).map((i) => i.id)
    if (missing.length) void client.write({ type: "feed.draft", items: missing, explicit: true }, "bulk-draft", "feed")
  }
  useTriageKeys(current && Boolean(cards || onSeeAll))
  useEffect(() => {
    const open = () => draftAll()
    window.addEventListener("remy:draft-all", open)
    return () => window.removeEventListener("remy:draft-all", open)
  })
  const enter = { initial: { opacity: 0, height: 0 }, animate: { opacity: 1, height: "auto" }, exit: { opacity: 0, height: 0 }, transition: spring, className: "overflow-hidden" } as const
  if (stream && empty && (loaded.feed || connection === "offline" || errors["load-feed"])) {
    return decisions ? <Section title={title} className="day-optional"><div data-live className="day-slot">{decisions}</div></Section> : null
  }
  return (
    <Section
      title={title}
      action={
        <span className="flex flex-wrap items-center gap-2 text-small text-muted-foreground">
          {tab === "you" && drafts.length > 1 && <Button disabled={!current} size="xs" variant="ghost" className="rounded-full text-muted-foreground" onClick={draftAll}>{drafts.slice(0, DRAFT_BATCH).every(i => i.draft || replyEdits[i.id]) ? "Review drafts" : `Draft ${Math.min(DRAFT_BATCH, drafts.length)} replies`}</Button>}
          {loaded.feed && waiting.length > 0 ? (
            <ToggleGroup data-live type="single" size="sm" spacing={0} value={tab} onValueChange={(v) => v && setTab(v as "you" | "waiting")} variant="outline" aria-label="Direction">
              <ToggleGroupItem value="you" className="h-6 gap-1.5 px-2.5 text-[12px]">For you <span className="tabular opacity-60"><NumberFlow value={count} /></span></ToggleGroupItem>
              <ToggleGroupItem value="waiting" className="h-6 gap-1.5 px-2.5 text-[12px]">Waiting on <span className="tabular opacity-60"><NumberFlow value={waiting.length} /></span></ToggleGroupItem>
            </ToggleGroup>
          ) : !stream && loaded.feed && count > 0 && <span className="tabular"><NumberFlow value={count} /></span>}
          {onSeeAll && inboxCount > 0 && <span className="tabular">{inboxCount} total</span>}
          {onSeeAll && <Button data-live size="xs" variant="ghost" onClick={onSeeAll}>Open Inbox</Button>}
        </span>
      }
    >
      <div className="space-y-2">
        {decisions && <div data-live className="day-slot">{decisions}</div>}
        <Approvals />
        {connection === "offline" && empty ? (
          <Empty>{emptyReason({ apps, connection, paused })}</Empty>
        ) : !loaded.feed || checkingApps || (empty && reading.length > 0) ? (
          !errors["load-feed"] && !(checkingApps && errors["load-apps"]) && <div className="space-y-1 px-3">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-[62px] rounded-row" />)}</div>
        ) : empty && (incomplete.size || errors["load-apps"]) ? null : empty ? (
          tab === "you" && onConnect && apps.length === 0 ? (
            <div className="flex flex-col items-start gap-2 px-3 py-3">
              <p className="text-small text-muted-foreground">No connected apps</p>
              <Button size="xs" variant="outline" className="rounded-full" onClick={onConnect}>Connect an app</Button>
            </div>
          ) : tab === "you" && inboxCount ? null : !full && feed.length && onSeeAll ? (
            <Button size="xs" variant="ghost" onClick={onSeeAll}>View in Inbox</Button>
          ) : <Empty>{paused || checked ? emptyReason({ apps, connection, paused }) : "No items to show"}</Empty>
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
                  {cards ? <Line item={item} app={byApp.get(item.app)} /> : <FeedRow item={item} app={byApp.get(item.app)} stream={stream} />}
                </motion.div>
              ))}
            </AnimatePresence>
            {bundle.length > 0 && <Bundle items={bundle} byApp={byApp} />}
            {main.length > limit && (
              <div className="ml-1.5 flex items-center gap-1">
                <ShowMore allowWhileStale hidden={main.length - limit} open={more} onToggle={() => { setMore(!more); onMore?.(!more) }} />
              </div>
            )}
          </div>
        )}
        {connection !== "offline" && <InlineError message={errors["load-apps"]} onRetry={() => client.loadApps()} />}
        {!stream && connection !== "offline" && incomplete.size > 0 && (
          <div role="status" className="space-y-1 pt-1">
            {[...incomplete].map(([id, read]) => (
              <div key={id} className="flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-[12px] text-muted-foreground">
                <CloudOff className="size-3.5 shrink-0" />
                <span className="min-w-0 flex-1 [overflow-wrap:anywhere]"><span className="font-medium text-foreground">{read.label}</span> · {read.status === "unchecked" ? "Not checked" : read.status === "partial" ? "Check incomplete" : "Couldn't check"}<br />
                  {read.last ? `Last checked ${new Date(read.last).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}` : "No successful check recorded"}
                </span>
                <Button size="xs" variant="ghost" className="h-6 rounded-full px-2.5" disabled={paused || connection !== "online"} onClick={() => read.channel === "calendar" ? client.refreshCalendar(true) : client.refreshFeed(false, true)}>Retry</Button>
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

/** The mail apps Remy can read for what needs you. Outlook stays Coming soon until it's verified. */
const mail = ["gmail", "outlook"]

/** Home leads with Connect your email after first run skipped it, until a mail app is connected. */
export const needsEmail = (settings: Settings | null | undefined, apps: ConnectedApp[] = []) =>
  Boolean(settings?.connect_email) && !apps.some((a) => mail.includes(a.slug) && a.status === "connected")

function ConnectButton({ slug, name }: { slug: string; name: string }) {
  const client = useClient()
  const { connectingApps, connection } = useRemyState()
  return (
    <Button size="sm" variant="outline" disabled={connection !== "online" || ["browser", "opening"].includes(connectingApps[slug]?.phase ?? "")} className="h-8 gap-2 rounded-full pr-3 pl-1.5 active:scale-[0.97]" onClick={() => client.connectApp(slug)}>
      <AppLogo src={`https://logos.composio.dev/api/${slug}`} name={name} className="size-5 rounded-full" />
      {name}
    </Button>
  )
}

export function ConnectApps({ compact, onBrowse, email }: { compact?: boolean; onBrowse?: () => void; email?: boolean }) {
  const client = useClient()
  const { apps, errors } = useRemyState()
  const connected = new Set(apps.map((a) => a.slug))
  const left = email ? ["gmail"] : popular.filter((slug) => !connected.has(slug))
  if (!left.length) return null
  const failures = left.map((slug) => <InlineError key={slug} message={errors[`connect-${slug}`]} onDismiss={() => client.clearError(`connect-${slug}`)} />)
  if (email) {
    return (
      <Section title="Connect your email">
        <div className="px-3">
          <p className="text-small text-pretty text-muted-foreground">Remy reads the last two weeks, read-only, to find what needs you. It never sends, deletes or changes anything without your OK.</p>
          <div className="mt-2.5 flex flex-wrap gap-1.5">
            <ConnectButton slug="gmail" name={names.gmail} />
            <Button size="sm" variant="outline" disabled aria-label="Outlook, coming soon" className="h-8 gap-2 rounded-full pr-3 pl-1.5">
              <AppLogo src="https://logos.composio.dev/api/outlook" name="Outlook" className="size-5 rounded-full grayscale" />
              Outlook <span className="text-faint">Coming soon</span>
            </Button>
          </div>
          {errors["load-apps"] && <div data-live><InlineError message={errors["load-apps"]} onRetry={() => client.loadApps()} /></div>}
          {failures}
        </div>
      </Section>
    )
  }
  return (
    <div className={cn("rounded-[14px] border bg-card", compact ? "p-3" : "p-4")}>
      <p className="text-[13.5px] font-medium">{compact ? "Connect more apps" : "Connect your apps"}</p>
      <div className="mt-3 flex flex-wrap gap-1.5">
        {left.map((slug) => <ConnectButton key={slug} slug={slug} name={names[slug]} />)}
        {onBrowse && <Button size="sm" variant="ghost" className="h-8 rounded-full text-muted-foreground" onClick={onBrowse}>Browse all apps</Button>}
      </div>
      {failures}
    </div>
  )
}
