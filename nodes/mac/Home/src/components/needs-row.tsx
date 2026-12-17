import { type MouseEvent } from "react"
import { ChevronRight, Paperclip } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { TextShimmer } from "@/components/ui/text-shimmer"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import type { ConnectedApp, FeedItem } from "@/bridge/types"
import { ago } from "@/lib/format"
import { clock } from "@/lib/clock"
import { whenOf, whoOf, whyOf, yesOf } from "@/lib/needs-line"
import { cn } from "@/lib/utils"
import { useClient, useRemyState } from "@/state"
import { AppLogo } from "./app-logo"
import { InlineError } from "./inline-error"
import { PressRow, RowActions } from "./press-row"
import { openDetail } from "@/lib/detail"
import { logoOf, PersonAvatar } from "./person"
import { appName } from "./evidence"
import { AddToDo, asksForAToDo } from "./add-todo"

const when = (item: FeedItem) => whenOf(item, clock(), (at) => ago(at, clock()))
const urgent = (item: FeedItem) => Boolean(item.due_at && item.due_at - clock() < 24 * 3_600_000)
const hot = (item: FeedItem) => urgent(item) || item.kind === "waiting"
const nameOf = (item: FeedItem, app?: ConnectedApp) => app?.name ?? appName(item.app).replace(/^./, (c) => c.toUpperCase())
const label = (item: FeedItem, app?: ConnectedApp) => [whoOf(item, nameOf(item, app)), item.title, whyOf(item), when(item)].filter(Boolean).join(". ")

/** Does what the row's button says: a reply, nudge or follow-through opens its draft; an invite is accepted; mail is marked read; the rest opens in its app. */
function useAct() {
  const client = useClient()
  return (item: FeedItem) => {
    const yes = yesOf(item)
    if (yes.kind === "reply" || yes.kind === "nudge" || yes.kind === "follow_up") return openDetail({ kind: "feed", id: item.id })
    if (yes.kind === "open") return client.send({ type: "open", target: item.url ?? item.app })
    if (yes.kind === "done") return void client.write({ type: "feed.act", item: item.id, action: "done" }, `feed-${item.id}`, "feed").then((result) => { if (result) toast("Marked read") })
    client.send({ type: "feed.act", item: item.id, action: "rsvp", answer: "yes" }, `feed-${item.id}`)
  }
}

function Who({ item, app, size }: { item: FeedItem; app?: ConnectedApp; size?: "sm" | "default" }) {
  const name = nameOf(item, app)
  if (item.from) return <PersonAvatar person={item.from} app={item.app} size={size} className="mt-0.5" />
  return <span className={cn("mt-0.5 grid shrink-0 place-items-center rounded-full bg-muted", size === "sm" ? "size-6" : "size-8")}><AppLogo src={app?.logo ?? logoOf(item.app)} name={name} className="size-4" /></span>
}

/** One item in two lines: who and what, then why it needs him in its own words; by when and what a yes does on the right. */
export function Line({ item, app }: { item: FeedItem; app?: ConnectedApp }) {
  const act = useAct()
  const yes = yesOf(item)
  return (
    <PressRow label={label(item, app)} detail={{ kind: "feed", id: item.id }} className="items-start gap-2.5 py-1.5">
      <Who item={item} app={app} size="sm" />
      <div className="min-w-0 flex-1">
        <p className="flex min-w-0 items-baseline gap-2 text-body">
          <span className="max-w-[45%] shrink-0 truncate font-medium">{whoOf(item, nameOf(item, app))}</span>
          <span className="min-w-0 truncate text-muted-foreground">{item.title}</span>
        </p>
        {whyOf(item) && <p className="truncate text-small text-muted-foreground" title={whyOf(item)}>{whyOf(item)}</p>}
      </div>
      <div className="flex shrink-0 flex-col items-end gap-0.5">
        <span className={cn("text-small tabular", hot(item) ? "text-coral" : "text-faint")}>{when(item)}</span>
        <RowActions className="-mr-1">
          {asksForAToDo(item) && <span className="opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-within:opacity-100"><AddToDo item={item} look="icon" /></span>}
          <Button size="xs" variant="ghost" className="h-6 rounded-full px-2 text-muted-foreground group-hover:bg-secondary group-hover:text-foreground" onClick={() => act(item)}>{yes.label}</Button>
        </RowActions>
      </div>
    </PressRow>
  )
}

/** Low-value items folded into one row; open it to see them. */
export function Bundle({ items, byApp }: { items: FeedItem[]; byApp: Map<string, ConnectedApp> }) {
  const apps = [...new Set(items.map((i) => i.app))]
  return (
    <Collapsible>
      <CollapsibleTrigger asChild>
        <button className="group/b flex w-full items-center gap-3 rounded-[10px] px-3 py-1 text-left outline-none transition-colors duration-150 hover:bg-muted/70 focus-visible:ring-2 focus-visible:ring-ring/50">
          <span className="flex shrink-0 gap-1">{apps.slice(0, 3).map((a) => <AppLogo key={a} src={byApp.get(a)?.logo ?? logoOf(a)} name={a} className="size-4 rounded-[4px]" />)}</span>
          <span className="min-w-0 flex-1 truncate text-body text-muted-foreground"><span className="font-medium text-foreground tabular">{items.length} updates</span> · {items.map((i) => i.title).join(", ")}</span>
          <ChevronRight className="size-3.5 shrink-0 text-faint transition-transform duration-200 group-data-[state=open]/b:rotate-90" />
        </button>
      </CollapsibleTrigger>
      <CollapsibleContent className="overflow-hidden data-[state=closed]:animate-collapsible-up data-[state=open]:animate-collapsible-down">
        <div className="pl-4">{items.map((i) => <Line key={i.id} item={i} app={byApp.get(i.app)} />)}</div>
      </CollapsibleContent>
    </Collapsible>
  )
}

/** Inbox's row: who, the app and by when; what it is; why it needs him; and the one yes, always in view. */
export function FeedRow({ item, app }: { item: FeedItem; app?: ConnectedApp }) {
  const client = useClient()
  const act = useAct()
  const { errors } = useRemyState()
  const target = `feed-${item.id}`
  const yes = yesOf(item)
  const name = nameOf(item, app)
  return (
    <PressRow label={label(item, app)} detail={{ kind: "feed", id: item.id }}>
      <Who item={item} app={app} />
      <div className="min-w-0 flex-1">
        <p className="flex min-w-0 items-baseline gap-1.5 text-small text-muted-foreground">
          <span className="min-w-0 truncate font-medium text-foreground">{whoOf(item, name)}</span>
          {item.from && <><span className="text-faint">·</span><span className="shrink-0">{name}</span></>}
          <span className="text-faint">·</span>
          <span className={cn("shrink-0 tabular", hot(item) && "text-coral")}>{when(item)}</span>
        </p>
        <p className="mt-0.5 truncate text-body font-medium">{item.title}</p>
        {whyOf(item) && <p className="line-clamp-2 text-small text-muted-foreground">{whyOf(item)}</p>}
        <InlineError message={errors[target]} onDismiss={() => client.clearError(target)} />
      </div>
      <RowActions className="pt-0.5">
        {asksForAToDo(item) && <span className="opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-within:opacity-100"><AddToDo item={item} look="icon" /></span>}
        <Button size="xs" variant="secondary" className="rounded-full px-2.5" onClick={() => act(item)}>{yes.label}</Button>
      </RowActions>
    </PressRow>
  )
}

const replies = new Set<FeedItem["kind"]>(["reply", "mention", "waiting", "promised"])
/** The brain drafts replies for Gmail and Slack items (feed.draft), so only those get one on their card. */
export const draftable = (item: FeedItem) => item.reply_expected !== false && replies.has(item.kind) && (item.app === "gmail" || item.app === "slack")
/** Items Home has asked to draft this session; the brain keeps a draft for 7 days, so each is asked for once. */
export const asked = new Set<string>()
const tomorrowAt9 = () => { const t = new Date(clock()); t.setDate(t.getDate() + 1); t.setHours(9, 0, 0, 0); return t.getTime() }

/** Remy's reply, ready on the card: Send it, change it, or leave it for tomorrow. */
function ReadyReply({ item, name }: { item: FeedItem; name: string }) {
  const client = useClient()
  const { errors, writing, replyEdits } = useRemyState()
  const to = item.from?.name ?? name
  const target = `feed-${item.id}`
  const drafting = item.draft === undefined && asked.has(item.id) && writing["auto-drafts"]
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
        <button onClick={editAt} aria-label={`Edit the draft to ${to}: ${draft}`} className="mt-2 w-full cursor-text rounded-lg bg-muted/60 px-2.5 py-1.5 text-left text-small text-foreground/85 outline-none transition-colors duration-150 hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50">
          <span className="line-clamp-2">{draft}</span>
        </button>
      )}
      <div className="mt-auto flex w-full justify-end pt-2">
        <RowActions>
          {asksForAToDo(item) && <AddToDo item={item} look="short" />}
          <Button size="xs" variant="ghost" className="rounded-full px-2 text-muted-foreground" disabled={writing[target]} onClick={later}>Not now</Button>
          {(draft === undefined && !drafting) || item.maybe_sent ? (
            <Button size="xs" variant="pill" className="rounded-full px-2.5" onClick={() => openDetail({ kind: "feed", id: item.id })}>{yesOf(item).label}</Button>
          ) : (
            <>
              <Button size="xs" variant="pill" className="rounded-full px-2.5" disabled={drafting} onClick={() => edit()}>Edit</Button>
              <Button size="xs" className="rounded-full px-3 active:scale-[0.97]" disabled={drafting || writing[target] || !draft?.trim()} onClick={send}>{writing[target] ? "Sending…" : "Send"}</Button>
            </>
          )}
        </RowActions>
      </div>
      <InlineError message={errors[target]} onDismiss={() => client.clearError(target)} />
    </>
  )
}

/** Home's Needs you: a card per item with who, what, why in its own words and by when; a reply comes drafted. */
export function FeedCard({ item, app }: { item: FeedItem; app?: ConnectedApp }) {
  const act = useAct()
  const name = nameOf(item, app)
  const file = item.files?.[0]
  const yes = yesOf(item)
  const head = (
    <>
      <div className="flex w-full items-center gap-2">
        {item.from ? <PersonAvatar person={item.from} app={item.app} size="sm" /> : <AppLogo src={app?.logo ?? logoOf(item.app)} name={name} className="size-5" />}
        <span className="min-w-0 flex-1 truncate text-small font-medium">{whoOf(item, name)}</span>
        {file && <Paperclip className="size-3 shrink-0 text-faint" aria-label={file.name} />}
        <span className={cn("shrink-0 text-small tabular", hot(item) ? "text-coral" : "text-faint")}>{when(item)}</span>
      </div>
      <p className="mt-2 line-clamp-1 w-full text-body font-medium">{item.title}</p>
      {whyOf(item) && <p className="mt-0.5 line-clamp-2 w-full text-small text-muted-foreground" title={whyOf(item)}>{whyOf(item)}</p>}
    </>
  )
  const shell = "h-full flex-col gap-0 border bg-card p-2.5 shadow-[0_1px_2px_rgb(0_0_0/0.04)] hover:border-[var(--border-strong)] hover:bg-card"
  if (draftable(item)) {
    return (
      <PressRow label={label(item, app)} detail={{ kind: "feed", id: item.id }} className={shell}>
        {head}
        <ReadyReply item={item} name={name} />
      </PressRow>
    )
  }
  return (
    <PressRow label={label(item, app)} detail={{ kind: "feed", id: item.id }} className={shell}>
      {head}
      <div className="mt-auto flex w-full items-center gap-2 pt-2">
        {file && <span className="flex min-w-0 items-center gap-1.5 rounded-md bg-muted px-1.5 py-0.5 text-meta text-muted-foreground"><Paperclip className="size-3 shrink-0" /><span className="truncate">{file.name}</span></span>}
        <RowActions className="ml-auto">
          {asksForAToDo(item) && <AddToDo item={item} />}
          <Button size="xs" variant="secondary" className="rounded-full px-2.5" onClick={() => act(item)}>{yes.label}</Button>
        </RowActions>
      </div>
    </PressRow>
  )
}
