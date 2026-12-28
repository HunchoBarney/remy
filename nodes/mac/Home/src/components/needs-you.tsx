import { type MouseEvent, type ReactNode, useEffect, useEffectEvent, useRef, useState } from "react"
import { tinykeys } from "tinykeys"
import { motion } from "motion/react"
import { AnimatePresence } from "@/components/in-place"
import { MovingRow } from "@/components/moving-row"
import { ChevronRight, CloudOff, Mail, Paperclip } from "lucide-react"
import { toast } from "sonner"
import { Rolling } from "@/components/number"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { TextShimmer } from "@/components/ui/text-shimmer"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import type { ConnectedApp, FeedItem, Settings } from "@/bridge/types"
import { DRAFT_BATCH, type RemyState } from "@/bridge/client"
import { ago } from "@/lib/format"
import { clock } from "@/lib/clock"
import { inboxItems, reviewMail, theirs } from "@/lib/inbox"
import { useKnown } from "@/lib/known"
import { useMailFallback } from "@/lib/mail-fallback"
import { replyOf } from "@/lib/reply"
import { acceptInvite, feedInvite, inviteWhen } from "@/lib/invite"
import { InviteAnswer } from "@/components/invite-answer"
import { cn } from "@/lib/utils"
import { spring, useClient, useRemyState } from "@/state"
import { AppLogo } from "./app-logo"
import { ConfirmCard, Empty, Section, ShowMore } from "./cards"
import { InlineError } from "./inline-error"
import { later } from "./later"
import { emptyReason } from "./connection-notice"
import { accountRows, feedSources, issues, silentAccounts } from "@/bridge/connections"
import { PressRow, RowActions } from "./press-row"
import { All, Mark, Row, ROW_CARD, RowButton, SlimWords, useNewRows } from "./row"
import { openDetail } from "@/lib/detail"
import { NewerMail } from "./newer-mail"
import { logoOf, PersonAvatar } from "./person"
import { appName } from "./evidence"
import { AddToDo, asksForAToDo } from "./add-todo"
import { TeachMail, teachable } from "./teach-mail"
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
const inviteTime = (item: FeedItem) => item.kind === "invite" ? inviteWhen(item) : undefined
const urgent = (item: FeedItem) => Boolean(item.due_at && item.due_at - clock() < 24 * 3_600_000)

function act(client: ReturnType<typeof useClient>, item: FeedItem, main: NonNullable<(typeof primary)[FeedItem["kind"]]>) {
  if (main.action === "reply") return openDetail({ kind: "feed", id: item.id })
  if (main.action === "open") return client.send({ type: "open", target: item.url ?? item.app })
  void acceptInvite(client, item)
}

/** One line per item: who, what, and the evidence for its rank. */
export function Line({ item, app }: { item: FeedItem; app?: ConnectedApp }) {
  const from = useKnown()(item.from)
  const client = useClient()
  const invite = feedInvite(item, useRemyState().features)
  const main = invite ? undefined : mainAction(item)
  const name = app?.name ?? item.app
  if (useNewRows()) return (
    <Row slim label={`${from?.name ?? name}: ${item.title}`} detail={{ kind: "feed", id: item.id }}
      lead={from ? <PersonAvatar person={from} app={item.app} size="sm" /> : <AppLogo src={app?.logo ?? logoOf(item.app)} name={name} className="size-4" />}
      title={<SlimWords column name={from?.name ?? name} rest={[item.title]} />}
      end={<span className={cn(urgent(item) && "text-coral")}>{inviteTime(item) ?? when(item)}</span>}
      more={<>
        <TeachMail item={item} needs={false} />
        {asksForAToDo(item) && <AddToDo item={item} look="icon" />}
        {invite && <InviteAnswer invite={invite} leaves className="max-w-72" />}
        {main && <Button data-live={main.action !== "rsvp" || undefined} size="xs" variant="ghost" className="rounded-full px-2.5" onClick={() => act(client, item, main)}>{main.label}</Button>}
      </>} />
  )
  return (
    <PressRow label={`${from?.name ?? name}: ${item.title}`} detail={{ kind: "feed", id: item.id }} className="items-center py-1">
      {from ? <PersonAvatar person={from} app={item.app} size="sm" /> : <span className="grid size-6 shrink-0 place-items-center"><AppLogo src={app?.logo ?? logoOf(item.app)} name={name} className="size-4" /></span>}
      <p className="flex min-w-0 flex-1 items-baseline gap-2 text-body">
        <span className="max-w-[40%] shrink-0 truncate font-medium">{from?.name ?? name}</span>
        <span className={cn("text-muted-foreground", item.kind === "invite" ? "wrap-anywhere" : "truncate")}>{item.title}</span>
      </p>
      <span className={cn("shrink-0 text-small tabular", urgent(item) || item.kind === "waiting" ? "text-coral" : "text-faint")}>{inviteTime(item) ?? when(item)}</span>
      {(invite || main || asksForAToDo(item) || teachable(item)) && (
        <RowActions className="-my-1 w-0 overflow-hidden opacity-0 transition-opacity group-hover:w-auto group-hover:opacity-100 group-focus-within:w-auto group-focus-within:opacity-100">
          <TeachMail item={item} needs={false} />
          {asksForAToDo(item) && <AddToDo item={item} look="icon" />}
          {invite && <InviteAnswer invite={invite} leaves className="max-w-72" />}
          {main && <Button data-live={main.action !== "rsvp" || undefined} size="xs" variant="secondary" className="rounded-full px-2.5" onClick={() => act(client, item, main)}>{main.label}</Button>}
        </RowActions>
      )}
    </PressRow>
  )
}

/** Low-value items folded into one row; open it to see them. */
function Bundle({ items, byApp }: { items: FeedItem[]; byApp: Map<string, ConnectedApp> }) {
  const apps = [...new Set(items.map((i) => i.app))]
  const rows = useNewRows()
  return (
    <Collapsible>
      <CollapsibleTrigger asChild>
        <button data-live className={cn("group/b flex w-full items-center gap-3 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/50", rows ? "shared-row min-h-[38px] px-3.5 py-1.5 hover:bg-(--row) focus-visible:ring-inset" : "rounded-[10px] px-3 py-1 hover:bg-muted/70")}>
          <span className={cn("flex shrink-0", rows ? "w-8 justify-center -space-x-1" : "gap-1")}>{apps.slice(0, 3).map((a) => <AppLogo key={a} src={byApp.get(a)?.logo ?? logoOf(a)} name={a} className={rows ? "size-3.5 rounded-[4px]" : "size-4 rounded-[4px]"} />)}</span>
          <span className="min-w-0 flex-1 truncate text-body text-muted-foreground"><span className="font-medium text-foreground tabular">{items.length} {items.length === 1 ? "update" : "updates"}</span> · {apps.map((a) => byApp.get(a)?.name ?? appName(a).replace(/^./, (c) => c.toUpperCase())).join(", ")}</span>
          <ChevronRight className="size-3.5 shrink-0 text-faint transition-transform group-data-[state=open]/b:rotate-90" />
        </button>
      </CollapsibleTrigger>
      <CollapsibleContent className="overflow-hidden data-[state=closed]:animate-collapsible-up data-[state=open]:animate-collapsible-down">
        <div className={rows ? undefined : "pl-4"}>{items.map((i) => <Line key={i.id} item={i} app={byApp.get(i.app)} />)}</div>
      </CollapsibleContent>
    </Collapsible>
  )
}

export function FeedRow({ item, app, possibleReply }: { item: FeedItem; app?: ConnectedApp; possibleReply?: boolean }) {
  const from = useKnown()(item.from)
  const client = useClient()
  const state = useRemyState()
  const { errors } = state
  const draft = draftable(item) && !item.maybe_sent && replyOf(item, state).text.trim()
  const target = `feed-${item.id}`
  const invite = feedInvite(item, state.features)
  const main = invite ? undefined : mainAction(item)
  const name = app?.name ?? item.app
  const quoted = item.app === "slack" && item.kind === "mention" && /^#|^Direct message$/.test(item.title)
  const said = quoted ? item.snippet : undefined
  const handle = item.from?.handle ?? ""
  const where = possibleReply ? "May need your reply" : reviewMail(item) ? "For review" : said ? item.title.replace(/^#/, "in #") : /^#|^DM$/.test(handle) ? `in ${handle}` : verb[item.kind]
  if (useNewRows()) {
    const at = when(item), soon = urgent(item) || /^due/i.test(at)
    const time = <span className={cn("tabular", soon && "text-coral")}>{soon ? at.replace(/^d/, "D") : at}</span>
    return (
      <Row label={`${from?.name ?? name}: ${item.title}`} detail={{ kind: "feed", id: item.id }} title={said ?? item.title}
        lead={from ? <PersonAvatar person={from} app={item.app} /> : <Mark><AppLogo src={app?.logo} name={name} className="size-4" /></Mark>}
        about={[soon && time, from?.name ?? name, where.replace(/^in #/, "#"), inviteTime(item), item.clash && <span className="text-coral">Overlaps {item.clash}</span>, !soon && !inviteTime(item) && time]}
        words={!inviteTime(item) && (draft ? <><span className="text-muted-foreground">Draft:</span> {draft}</> : (!said && (item.ask || item.snippet)) || (item.under && !quoted && "\u00a0") || undefined)}
        actions={main && <RowButton data-live={main.action !== "rsvp" || undefined} onClick={() => act(client, item, main)}>{draft || item.kind === "waiting" ? "Review" : main.label}</RowButton>}
        more={(asksForAToDo(item) || teachable(item)) && <><TeachMail item={item} needs={false} />{asksForAToDo(item) && <AddToDo item={item} look="icon" />}</>}>
        {invite && <RowActions className="mt-1.5"><InviteAnswer invite={invite} leaves /></RowActions>}
        <InlineError message={errors[target]} onDismiss={() => client.clearError(target)} />
      </Row>
    )
  }
  return (
    <PressRow label={`${from?.name ?? name}: ${item.title}`} detail={{ kind: "feed", id: item.id }}>
      {from ? <PersonAvatar person={from} app={item.app} className="mt-0.5" /> : <span className="mt-0.5 grid size-8 shrink-0 place-items-center rounded-full bg-muted"><AppLogo src={app?.logo} name={name} className="size-4" /></span>}
      <div className="min-w-0 flex-1">
        <p className="flex items-baseline gap-1.5 text-small text-muted-foreground">
          {from && <span className="truncate font-medium text-foreground">{from.name}</span>}
          <span className="shrink-0">{where}</span>
          <span className="text-faint">·</span>
          <span className={cn("shrink-0 tabular", urgent(item) && "text-coral")}>{when(item)}</span>
        </p>
        <p className={cn("mt-0.5 text-body font-medium", item.kind === "invite" ? "wrap-anywhere" : "truncate")}>{said ?? item.title}</p>
        {inviteTime(item) ? <p className="text-small text-muted-foreground tabular">{inviteTime(item)}{item.clash && <span className="text-coral"> · Overlaps {item.clash}</span>}</p> : draft ? <p className="truncate text-small text-muted-foreground"><span className="font-medium">↳ Draft</span> {draft}</p> :
          !said && (item.ask || item.snippet || item.under && !quoted) ? <p className="truncate text-small text-muted-foreground">{item.ask || item.snippet || "\u00a0"}</p> : null}
        {invite && <RowActions className="mt-1.5"><InviteAnswer invite={invite} leaves /></RowActions>}
        <InlineError message={errors[target]} onDismiss={() => client.clearError(target)} />
      </div>
      {(main || asksForAToDo(item) || teachable(item)) && (
        <RowActions className="pt-0.5">
          <TeachMail item={item} needs={false} />
          {asksForAToDo(item) && <AddToDo item={item} look="icon" />}
          {main && (
            <Button
              data-live={main.action !== "rsvp" || undefined}
              size="xs"
              variant="secondary"
              className="rounded-full px-2.5"
              onClick={() => act(client, item, main)}
            >
              {draft || item.kind === "waiting" ? "Review" : main.label}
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
  const from = useKnown()(item.from)
  const client = useClient()
  const state = useRemyState()
  const { errors, writing, replyEdits, stale } = state
  const to = from?.name ?? name
  const target = `feed-${item.id}`
  const drafting = item.draft === undefined && !item.saved_reply && askedFor(client).has(item.id) && writing["auto-drafts"]
  const { text, base, behind } = replyOf(item, state)
  const draft = text || replyEdits[item.id] !== undefined ? text : undefined
  const send = () => {
    if (text.trim() && !behind) void client.sendReplies([{ item: item.id, text: text.trim(), ...base }], target)
  }
  const later = () => {
    client.snooze(item.id, tomorrowAt9(), "Snoozed until tomorrow 9 AM")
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
        <button data-live onClick={editAt} aria-label={`Edit the draft to ${to}: ${draft}`} className="mt-2 w-full cursor-text rounded-lg bg-muted/60 px-2.5 py-1.5 text-left text-small text-foreground/85 outline-none transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50">
          <span className="line-clamp-2">{draft}</span>
        </button>
      )}
      {item.saved_reply && (behind || draft === undefined) && <p className="mt-1.5 w-full text-small text-muted-foreground">{behind ? "Your reply changed in Mail" : "Your unsent reply is in Mail"}</p>}
      <div className="mt-auto flex w-full justify-end pt-2">
        <RowActions>
          {asksForAToDo(item) && <AddToDo item={item} look="short" />}
          <Button size="xs" variant="ghost" className="rounded-full px-2 text-muted-foreground aria-disabled:opacity-50" disabled={writing[target]} aria-disabled={stale.feed !== undefined} onClick={later}>Not now</Button>
          {(draft === undefined && !drafting) || item.maybe_sent ? (
            <Button data-live size="xs" variant="pill" className="rounded-full px-2.5" onClick={() => openDetail({ kind: "feed", id: item.id })}>Reply</Button>
          ) : behind || item.app === "gmail" ? (
            <Button data-live size="xs" variant="pill" className="rounded-full px-2.5" onClick={() => edit()}>Review</Button>
          ) : (
            <>
              <Button data-live size="xs" variant="pill" className="rounded-full px-2.5" disabled={drafting} onClick={() => edit()}>Edit</Button>
              <Button variant="primary" size="xs" className="rounded-full px-3" disabled={stale.feed !== undefined || drafting || writing[target] || !draft?.trim()} onClick={send}>{writing[target] ? "Sending…" : "Send"}</Button>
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
  const from = useKnown()(item.from)
  const client = useClient()
  const invite = feedInvite(item, useRemyState().features)
  const main = invite ? undefined : mainAction(item)
  const name = app?.name ?? item.app
  const file = item.files?.[0]
  if (draftable(item)) {
    return (
      <PressRow label={`${from?.name ?? name}: ${item.title}`} detail={{ kind: "feed", id: item.id }} className="h-full flex-col gap-0 border bg-card p-2.5 shadow-[0_1px_2px_rgb(0_0_0/0.04)] hover:border-[var(--border-strong)] hover:bg-card">
        <div className="flex w-full items-center gap-2">
          {from ? <PersonAvatar person={from} app={item.app} size="sm" /> : <AppLogo src={app?.logo} name={name} className="size-5" />}
          <span className="min-w-0 flex-1 truncate text-small font-medium">{from?.name ?? name}</span>
          {file && <Paperclip className="size-3 shrink-0 text-faint" aria-label={file.name} />}
          <span className={cn("shrink-0 text-small tabular", urgent(item) || item.kind === "waiting" ? "text-coral" : "text-faint")}>{when(item)}</span>
        </div>
        <p className="mt-2 line-clamp-1 w-full text-body font-medium">{item.title}</p>
        <NewerMail item={item.id} />
        <ReadyReply item={item} name={name} />
      </PressRow>
    )
  }
  return (
    <PressRow label={`${from?.name ?? name}: ${item.title}`} detail={{ kind: "feed", id: item.id }} className="h-full flex-col gap-0 border bg-card p-2.5 shadow-[0_1px_2px_rgb(0_0_0/0.04)] hover:border-[var(--border-strong)] hover:bg-card">
      <div className="flex w-full items-center gap-2">
        {from ? <PersonAvatar person={from} app={item.app} size="sm" /> : <AppLogo src={app?.logo} name={name} className="size-5" />}
        <span className="min-w-0 flex-1 truncate text-small font-medium">{from?.name ?? name}</span>
        <span className={cn("shrink-0 text-small tabular", urgent(item) ? "text-coral" : "text-faint")}>{when(item)}</span>
      </div>
      <p className={cn("mt-2 w-full text-body font-medium", item.kind === "invite" ? "wrap-anywhere" : "line-clamp-1")}>{item.title}</p>
      {inviteTime(item) ? <p className="mt-0.5 w-full text-small text-muted-foreground tabular">{inviteTime(item)}{item.clash && <span className="text-coral"> · Overlaps {item.clash}</span>}</p> : item.snippet && <p className="mt-0.5 line-clamp-1 w-full text-small text-muted-foreground">{item.snippet}</p>}
      <div className="mt-auto flex w-full items-center gap-2 pt-2">
        {file && <span className="flex min-w-0 items-center gap-1.5 rounded-md bg-muted px-1.5 py-0.5 text-small text-muted-foreground"><Paperclip className="size-3 shrink-0" /><span className="truncate">{file.name}</span></span>}
        {invite && <RowActions><InviteAnswer invite={invite} leaves /></RowActions>}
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

const Drafts = later(() => import("./drafts").then((m) => m.Drafts))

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
    return tinykeys(window, {
      j: move(1),
      k: move(-1),
      r: onRow((id) => openDetail({ kind: "feed", id })),
      e: onRow((id) => { void client.write({ type: "feed.act", item: id, action: "done" }, `feed-${id}`, "feed").then((result) => { if (result) toast("Cleared from Inbox") }) }, true),
      h: onRow((id) => { client.snooze(id, tomorrowAt9(), "Snoozed until tomorrow 9 AM") }, true),
    })
  }, [on, client])
}

const ranked = (feed: FeedItem[]) => [...feed].sort((a, b) => (a.rank ?? 50) - (b.rank ?? 50) || b.at - a.at)

/** The items Home's Needs you shows before "Show more". */
export const topNeeds = (state: RemyState, limit: number, judged = false) => ranked(inboxItems(state, judged).feed.filter((f) => !theirs(f) && !f.bundle)).slice(0, limit)

export function Approvals() {
  const { confirms } = useRemyState()
  const rows = useNewRows()
  return (
    <AnimatePresence initial={false}>
      {confirms.map((c) => (
        <MovingRow key={c.id}>
          <div className={rows ? ROW_CARD : "px-3 pb-2"}><ConfirmCard confirm={c} row={rows} /></div>
        </MovingRow>
      ))}
    </AnimatePresence>
  )
}

type NeedsYouProps = { title?: string; seeAll?: string; limit?: number; onMore?: (open: boolean) => void; onSeeAll?: () => void; onConnect?: () => void; full?: boolean; cards?: boolean; stream?: boolean; judged?: boolean; decisions?: ReactNode; decided?: number; /** Whether the caller has nothing to show in `decisions`, so an empty list says so. */ clear?: boolean }

/** `decisions` are the caller's own cards and `decided` how many of them count. With `judged` each card brings the space below it. */
export function NeedsYou(props: NeedsYouProps) {
  const { updates } = useRemyState()
  const rows = useNewRows()
  return (
    <>
      <ActionQueue {...props} />
      {updates.length > 0 && (
        <Section title="Updates">
          <ul className={rows ? undefined : "space-y-1 px-3"}>
            {updates.map((summary) => (
              <li key={summary} className={cn("flex items-start text-body", rows ? "shared-row gap-3 px-3.5 py-2.5 [&>svg]:mx-2" : "gap-2 py-1")}>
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

function useAutoDrafts(candidates: FeedItem[], { replyEdits, connection, writing, stale }: RemyState) {
  const client = useClient()
  const unasked = candidates.filter((i) => draftable(i) && i.reply_expected !== null && i.draft === undefined && !i.saved_reply && replyEdits[i.id] === undefined && !i.maybe_sent && !askedFor(client).has(i.id)).map((i) => i.id)
  const ids = unasked.join()
  const drafting = writing["auto-drafts"]
  const requestDrafts = useEffectEvent(() => {
    if (!unasked.length || drafting || connection !== "online") return
    const asked = askedFor(client)
    unasked.forEach((id) => asked.add(id))
    void client.write({ type: "feed.draft", items: unasked }, "auto-drafts", "feed")
  })
  useEffect(() => { requestDrafts() }, [client, connection, stale.feed, drafting, ids])
}

function useDraftReview(drafts: FeedItem[], current: boolean, { writing, replyEdits }: RemyState) {
  const client = useClient()
  const [review, setReview] = useState<string[] | null>(null)
  /** What Review drafts has asked for since it opened. */
  const wanted = useRef(new Set<string>())
  const draftAll = () => {
    if (!current || review || !drafts.length) return
    wanted.current.clear()
    setReview(drafts.slice(0, DRAFT_BATCH).map((i) => i.id))
  }
  // Where an earlier opening's drafts are still coming, this one's are asked for after those.
  useEffect(() => {
    if (!review || !current || writing["bulk-draft"]) return
    const missing = drafts.filter((i) => review.includes(i.id) && !i.draft && !i.saved_reply && replyEdits[i.id] === undefined && !wanted.current.has(i.id)).map((i) => i.id)
    missing.forEach((id) => wanted.current.add(id))
    if (missing.length) void client.write({ type: "feed.draft", items: missing, explicit: true }, "bulk-draft", "feed")
  })
  return { review, setReview, draftAll }
}

function ActionQueue({ title = "Needs you", seeAll = "Open Inbox", limit = 5, onMore, onSeeAll, onConnect, full, cards, stream, judged, decisions, decided = 0, clear }: NeedsYouProps) {
  const newRows = useNewRows()
  const client = useClient()
  const state = useRemyState()
  useMailFallback()
  const { apps, confirms, loaded, connection, errors, replyEdits, paused, stale, reading } = state
  const { feed, count: inboxCount, needs, pendingMail, possibleReplies } = inboxItems(state, judged)
  const incomplete = issues(state)
  const accounts = accountRows(state)
  const checked = apps.length > 0 && accounts.every(row => row.healthy)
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
  const topIds = top.map((item) => item.id).join()
  const rows = main.slice(top.length, more ? main.length : limit)
  const count = needs + decided
  const empty = items.length === 0 && confirms.length === 0
  const checkingApps = empty && !loaded.apps
  const drafts = all.filter((i) => (i.kind === "reply" || i.kind === "mention") && draftable(i) && !i.maybe_sent && !(i.saved_reply && !replyOf(i, state).text))
  const current = stale.feed === undefined && stale.apps === undefined
  const candidates = !current ? [] : stream || full ? forYou.filter((f) => !f.bundle).slice(0, Math.min(2, limit)) : top
  useAutoDrafts(candidates, state)
  const { review, setReview, draftAll } = useDraftReview(drafts, current, state)
  useTriageKeys(current && Boolean(cards || onSeeAll))
  useEffect(() => {
    const open = () => draftAll()
    window.addEventListener("remy:draft-all", open)
    return () => window.removeEventListener("remy:draft-all", open)
  })
  /** Home has nothing to say here but the caller's cards, which stay in place, with what he typed in them, as rows come and go. */
  const bare = stream && empty && (loaded.feed || connection === "offline" || Boolean(errors["load-feed"]))
  if (bare && !decisions && !newRows) return null
  /** In the new app the list is always here, and an empty one says how things stand in a word or two. */
  const calendarPending = apps.some(app => app.slug === "googlecalendar" && app.status === "connected") && (state.calendar?.checkedAt === undefined || stale.calendar !== undefined)
  const unavailable = accounts.some(({ app, account }) => feedSources.has(app.slug) && (account.status !== "connected" || ("removal" in account && account.removal)))
  const checking = checkingApps || !current || !state.feedCurrent || reading.length > 0 || pendingMail || calendarPending
  const missing = newRows && empty && !checking && (silentAccounts(state, "feed").length || silentAccounts(state, "calendar").length)
  const failed = unavailable || incomplete.size || missing || errors["load-apps"] || state.calendar?.incomplete?.length || state.calendar?.conflicting
  const status = newRows && empty && connection !== "offline" && !paused
    ? failed ? "Not everything could be checked" : loaded.feed && checking ? "Checking…" : undefined
    : undefined
  const quiet = newRows && bare && clear ? connection === "offline" ? "Offline" : paused ? "Remy is paused" : status ?? "Nothing right now" : undefined
  return (
    <Section
      title={title}
      className={bare && !newRows ? "day-optional" : undefined}
      action={
        <span className="flex flex-wrap items-center gap-2 text-small text-muted-foreground">
          {tab === "you" && drafts.length > 1 && <Button disabled={!current} size="xs" variant="ghost" className="rounded-full text-muted-foreground" onClick={draftAll}>{drafts.slice(0, DRAFT_BATCH).every(i => i.draft || replyEdits[i.id]) ? "Review drafts" : `Draft ${Math.min(DRAFT_BATCH, drafts.length)} replies`}</Button>}
          {loaded.feed && waiting.length > 0 ? (
            <ToggleGroup data-live type="single" size="sm" spacing={0} value={tab} onValueChange={(v) => v && setTab(v as "you" | "waiting")} variant="outline" aria-label="Direction">
              <ToggleGroupItem value="you" className="gap-1.5 px-2.5">For you <span className="tabular opacity-60"><Rolling value={count} /></span></ToggleGroupItem>
              <ToggleGroupItem value="waiting" className="gap-1.5 px-2.5">Waiting on others <span className="tabular opacity-60"><Rolling value={waiting.length} /></span></ToggleGroupItem>
            </ToggleGroup>
          ) : !stream && (loaded.feed || decided > 0) && count > 0 && <span className="tabular"><Rolling value={count} /></span>}
          {newRows && onSeeAll && count > 0 && <All onClick={onSeeAll}>All {count}</All>}
          {!newRows && onSeeAll && count > 0 && <span className="tabular">{count} total</span>}
          {!newRows && onSeeAll && <Button data-live size="xs" variant="ghost" onClick={onSeeAll}>{seeAll}</Button>}
        </span>
      }
    >
      <div className={newRows ? undefined : "space-y-2"}>
        {!newRows && !stream && connection !== "offline" && incomplete.size > 0 && (
          <div role="status" className="space-y-1 pt-1">
            {[...incomplete].map(([id, read]) => (
              <div key={id} className="flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-small text-muted-foreground">
                <CloudOff className="size-3.5 shrink-0" />
                <span className="min-w-0 flex-1 [overflow-wrap:anywhere]"><span className="font-medium text-foreground">{read.label}</span> · {read.status === "unchecked" ? "Not checked" : read.status === "partial" ? "Check incomplete" : "Couldn't check"}<br />
                  {read.last ? `Last checked ${new Date(read.last).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}` : "No successful check recorded"}
                </span>
                <Button size="xs" variant="ghost" className="rounded-full px-2.5" disabled={paused || connection !== "online"} onClick={() => read.channel === "calendar" ? client.refreshCalendar(true) : client.refreshFeed(false, true)}>Retry</Button>
              </div>
            ))}
          </div>
        )}
        {decisions && <div data-live className={cn("day-slot", judged && "mb-0")}>{decisions}</div>}
        <div className="mb-0 empty:hidden"><Approvals /></div>
        {bare ? quiet && <Empty>{quiet}</Empty> : empty && (connection === "offline" || (paused && !(loaded.feed && loaded.apps))) ? (
          <Empty>{emptyReason({ apps, connection, paused })}</Empty>
        ) : status ? <Empty>{status}</Empty> : !loaded.feed || checkingApps || (empty && (pendingMail || reading.length > 0 || (stale.feed !== undefined && !paused && !errors["load-feed"]))) ? (
          !errors["load-feed"] && !(checkingApps && errors["load-apps"]) && <div className={cn("space-y-1 px-3", newRows && "py-3")}>{[0, 1, 2].map((i) => <Skeleton key={i} className="h-[62px] rounded-row" />)}</div>
        ) : empty && (incomplete.size || errors["load-apps"] || errors["load-feed"]) ? newRows && <Empty>Not everything could be checked</Empty> : empty ? (
          tab === "you" && onConnect && apps.length === 0 ? (
            <div className="flex flex-col items-start gap-2 px-3 py-3">
              <p className="text-small text-muted-foreground">No connected apps</p>
              <Button size="xs" variant="outline" className="rounded-full" onClick={onConnect}>Connect an app</Button>
            </div>
          ) : tab === "you" && (inboxCount || decisions) ? null : !full && feed.length && onSeeAll ? (
            <Button size="xs" variant="ghost" onClick={onSeeAll}>View in Inbox</Button>
          ) : <Empty>{paused || checked ? emptyReason({ apps, connection, paused }) : "No items to show"}</Empty>
        ) : (
          <div>
            {top.length > 0 && (
              <motion.div layout layoutDependency={topIds} className="mb-1 grid grid-cols-1 gap-2 px-3 group-data-[room~=360]/home:grid-cols-2">
                <AnimatePresence initial={false} mode="popLayout">
                  {top.map((item) => (
                    <motion.div layout layoutDependency={topIds} key={item.id} data-item={item.id} initial={{ opacity: 0, scale: 0.98 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.98 }} transition={spring}>
                      <FeedCard item={item} app={byApp.get(item.app)} />
                    </motion.div>
                  ))}
                </AnimatePresence>
              </motion.div>
            )}
            <AnimatePresence initial={false}>
              {rows.map((item) => (
                <MovingRow key={item.id} data-item={item.id}>
                  {cards ? <Line item={item} app={byApp.get(item.app)} /> : <FeedRow item={item} app={byApp.get(item.app)} possibleReply={possibleReplies.has(item.id)} />}
                </MovingRow>
              ))}
            </AnimatePresence>
            {bundle.length > 0 && <Bundle items={bundle} byApp={byApp} />}
            {main.length > limit && !(newRows && stream) && (
              <div className="ml-1.5 flex items-center gap-1">
                <ShowMore allowWhileStale hidden={main.length - limit} open={more} onToggle={() => { setMore(!more); onMore?.(!more) }} />
              </div>
            )}
          </div>
        )}
        {!bare && connection !== "offline" && <InlineError message={errors["load-apps"]} onRetry={() => client.loadApps()} />}
        {full && connection !== "offline" && stale.feed === undefined && !incomplete.size && <InlineError message={errors["load-feed"]} onRetry={() => client.refreshFeed(false, true)} />}
      </div>
      <InlineError message={errors.drafts} onDismiss={() => client.clearError("drafts")} />
      {review && !bare && <Drafts items={review.flatMap((id) => feed.filter((row) => row.id === id && draftable(row)))} onClose={() => setReview(null)} />}
    </Section>
  )
}

const popular = ["gmail", "googlecalendar", "slack", "notion", "linear", "github"]
export const names: Record<string, string> = { gmail: "Gmail", googlecalendar: "Google Calendar", slack: "Slack", notion: "Notion", linear: "Linear", github: "GitHub" }

/** The mail apps Remy can read for what needs you. Outlook stays Coming soon until it's verified. */
const mail = ["gmail", "outlook"]

/** Home leads with Connect your email after first run skipped it, until a mail app is connected. */
export const needsEmail = (settings: Settings | null | undefined, apps: ConnectedApp[] = []) =>
  Boolean(settings?.connect_email) && !apps.some((a) => mail.includes(a.slug) && a.status === "connected")

function ConnectButton({ slug, name }: { slug: string; name: string }) {
  const client = useClient()
  const { connectingApps, connection } = useRemyState()
  return (
    <Button size="sm" variant="outline" disabled={connection !== "online" || ["browser", "opening"].includes(connectingApps[slug]?.phase ?? "")} className="gap-2 rounded-full pr-3 pl-1.5" onClick={() => client.connectApp(slug)}>
      <AppLogo src={`https://logos.composio.dev/api/${slug}`} name={name} className="size-5 rounded-full" />
      {name}
    </Button>
  )
}

export function ConnectApps({ compact, onBrowse, email }: { compact?: boolean; onBrowse?: () => void; email?: boolean }) {
  const client = useClient()
  const { apps, errors } = useRemyState()
  const rows = useNewRows()
  const connected = new Set(apps.map((a) => a.slug))
  const left = email ? ["gmail"] : popular.filter((slug) => !connected.has(slug))
  if (!left.length) return null
  const failures = left.map((slug) => <InlineError key={slug} message={errors[`connect-${slug}`]} onDismiss={() => client.clearError(`connect-${slug}`)} />)
  if (email) {
    return (
      <Section title="Connect your email">
        <div className={rows ? "p-3.5" : "px-3"}>
          <p className="text-small text-pretty text-muted-foreground">Remy reads the last two weeks, read-only, to find what needs you. It never sends, deletes or changes anything without your OK.</p>
          <div className="mt-2.5 flex flex-wrap gap-1.5">
            <ConnectButton slug="gmail" name={names.gmail} />
            <Button size="sm" variant="outline" disabled aria-label="Outlook, coming soon" className="gap-2 rounded-full pr-3 pl-1.5">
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
      <p className="text-body font-medium">{compact ? "Connect more apps" : "Connect your apps"}</p>
      <div className="mt-3 flex flex-wrap gap-1.5">
        {left.map((slug) => <ConnectButton key={slug} slug={slug} name={names[slug]} />)}
        {onBrowse && <Button size="sm" variant="ghost" className="rounded-full text-muted-foreground" onClick={onBrowse}>Browse all apps</Button>}
      </div>
      {failures}
    </div>
  )
}
