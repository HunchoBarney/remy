import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type MouseEvent } from "react"
import { Archive, Check, CornerUpLeft, Inbox, Mail, MailOpen, Paperclip, RotateCw, Search, ShieldAlert, Star, Tag, Trash2, X } from "lucide-react"
import { PersonAvatar } from "@/components/person"
import { Button } from "@/components/ui/button"
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from "@/components/ui/input-group"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { TextShimmer } from "@/components/ui/text-shimmer"
import type { MailDesk, MailList } from "@/bridge/mail"
import type { MailRow as HomeMailRow } from "@/bridge/types"
import { clock } from "@/lib/clock"
import { morphId, openDetail } from "@/lib/detail"
import { useKnown } from "@/lib/known"
import type { MailAccount, MailRow } from "@/lib/mail"
import { conversationOf, mailInbox } from "@/lib/mail-inbox"
import { inLabel, mailKey } from "@/lib/mail-rows"
import { evidence, FOLDERS, group, labelColor, leaf, mailboxColor, SORTED, when, who } from "@/lib/mail-words"
import { cn } from "@/lib/utils"
import { useClient, useRemyState } from "@/state"
import { Act } from "./act"
import { change, dragging, pick, putAway, star, targets, unread } from "./actions"
import { FoldersBar } from "./folders-bar"
import { useDesk, useMail } from "./use-mail"

const ROW = 70, HEADING = 30, OVERSCAN = 420

type Line = { key: string; top: number; height: number; row?: MailRow; heading?: string }

function linesOf(rows: MailRow[], now: number, grouped: boolean): { lines: Line[]; height: number } {
  const lines: Line[] = []
  let top = 0, last = ""
  for (const row of rows) {
    const heading = grouped ? group(row.at, now) : last
    if (heading !== last) {
      lines.push({ key: "day:" + heading, top, height: HEADING, heading })
      top += HEADING
      last = heading
    }
    lines.push({ key: mailKey(row), top, height: ROW, row })
    top += ROW
  }
  return { lines, height: top }
}

/** The first line that ends below `y`. */
function lineAt(lines: Line[], y: number) {
  let low = 0, high = lines.length
  while (low < high) {
    const middle = (low + high) >> 1
    if (lines[middle].top + lines[middle].height <= y) low = middle + 1
    else high = middle
  }
  return low
}

function drag(e: DragEvent, desk: MailDesk, row: MailRow) {
  const { selected } = desk.snapshot()
  const rows = selected.has(mailKey(row)) ? [...selected].flatMap((key) => desk.row(key) ?? []) : [row]
  dragging.set(rows)
  e.dataTransfer.effectAllowed = "move"
  e.dataTransfer.setData("text/plain", "")
  const ghost = document.createElement("div")
  ghost.className = "fixed -top-24 left-0 max-w-64 truncate rounded-full bg-foreground px-3 py-1.5 text-small font-medium text-background"
  ghost.textContent = rows.length > 1 ? rows.length + " conversations" : row.subject || "(No subject)"
  document.body.append(ghost)
  e.dataTransfer.setDragImage(ghost, 12, 14)
  setTimeout(() => ghost.remove())
}

interface RowProps { row: MailRow; top: number; current: boolean; cursor: boolean; selected: boolean; picking: boolean; now: number; accounts: MailAccount[]; view?: string; both: boolean; desk: MailDesk }

const Row = memo(function Row({ row, top, current, cursor, selected, picking, now, accounts, view, both, desk }: RowProps) {
  const key = mailKey(row)
  const { text, face } = who({ ...row, people: row.people.map(useKnown()) })
  const mark = evidence(row, now)
  const own = accounts.find((account) => account.key === row.account)
  const tags = row.labels.flatMap((id) => id !== view && own?.labels.find((label) => label.id === id && label.kind === "user") || [])
  const hover = useRef<ReturnType<typeof setTimeout>>(undefined)
  const press = (e: MouseEvent) => {
    if (e.shiftKey || e.metaKey) return pick(desk, key, e.shiftKey)
    desk.go(row)
  }
  return (
    <div
      role="listitem" data-key={key} draggable onDragStart={(e) => drag(e, desk, row)} onDragEnd={() => dragging.set([])}
      onPointerEnter={() => { hover.current = setTimeout(() => desk.prefetch(row), 90) }} onPointerLeave={() => clearTimeout(hover.current)}
      className="group absolute inset-x-0 px-1.5 [content-visibility:auto]" style={{ top, height: ROW }}
    >
      <div className={cn("relative h-[68px] rounded-xl transition-colors", current || selected ? "bg-foreground/[0.08] dark:bg-foreground/[0.1]" : cursor ? "bg-foreground/[0.045]" : "group-hover:bg-foreground/[0.04]", cursor && !current && "shadow-[inset_0_0_0_1.5px_var(--border-strong)]")}>
        <button type="button" tabIndex={cursor || current ? 0 : -1} aria-current={current ? "true" : undefined} aria-label={[row.unread && "Unread", text, row.subject || "No subject", mark?.text, when(row.at, now)].filter(Boolean).join(", ")} onClick={press}
          className="absolute inset-0 flex items-start gap-2.5 rounded-xl py-2 pr-2.5 pl-4 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/50">
          {row.unread && <span aria-hidden className="absolute top-[19px] left-[5px] size-1.5 rounded-full bg-blue" />}
          <span className={cn("mt-px shrink-0 transition-opacity", picking || selected ? "opacity-0" : "group-hover:opacity-0")}><PersonAvatar person={{ name: face.name || face.email }} className="size-7" /></span>
          <span className="min-w-0 flex-1">
            <span className="flex items-baseline gap-1.5">
              <span dir="auto" className={cn("min-w-0 truncate", row.unread ? "font-semibold" : "text-foreground/85")}>{text}</span>
              {row.messages.length > 1 && <span className="shrink-0 text-meta text-muted-foreground tabular">{row.messages.length}</span>}
              {row.draft && text !== "Draft" && <span className="shrink-0 text-meta text-coral">Draft</span>}
              <span className="ml-auto flex shrink-0 items-center gap-1.5 self-center text-meta text-muted-foreground tabular group-hover:invisible">
                {both && <span aria-hidden title={own?.address} className="size-1.5 rounded-full" style={{ background: mailboxColor(accounts, row.account) }} />}
                {when(row.at, now)}
              </span>
            </span>
            <span className="flex items-center gap-1.5">
              <span dir="auto" className={cn("min-w-0 flex-1 truncate", row.unread && "font-medium")}>{row.subject || "(No subject)"}</span>
              {row.files && <Paperclip aria-label="Has files" className="size-3 shrink-0 text-muted-foreground" />}
              {row.starred && <Star aria-label="Starred" className="size-3 shrink-0 fill-[#F4B242] text-[#F4B242]" />}
            </span>
            <span className="flex items-center gap-1.5 text-small text-muted-foreground">
              {mark && <span title={mark.text} className={cn("flex shrink-0 items-center gap-1 font-medium", mark.soon ? "text-coral" : "text-[#2F5BD3] dark:text-[#9DB8FF]")}>{mark.waits !== undefined && <CornerUpLeft aria-hidden className="size-3.5" />}{mark.waits === undefined ? mark.text : mark.waits > 0 && mark.waits + " d"}</span>}
              {tags.map((label, i) => <span key={label.id} title={label.name} className="flex max-w-20 shrink-0 items-center gap-1 text-meta"><span aria-hidden className="size-1.5 shrink-0 rounded-[2px]" style={{ background: labelColor(label.name) }} />{i === 0 && <span className="truncate">{leaf(label.name)}</span>}</span>)}
              <span dir="auto" className="min-w-0 flex-1 truncate">{row.snippet}</span>
            </span>
          </span>
        </button>
        <button type="button" role="checkbox" aria-checked={selected} aria-label="Select" tabIndex={-1} onClick={(e) => pick(desk, key, e.shiftKey)}
          className={cn("absolute top-[9px] left-4 grid size-7 place-items-center rounded-full outline-none", picking || selected ? "opacity-100" : "opacity-0 group-hover:opacity-100")}>
          <span className={cn("grid size-4 place-items-center rounded-[5px] border", selected ? "border-primary bg-primary text-primary-foreground" : "border-[var(--border-strong)] bg-background/70")}>{selected && <Check className="size-3" strokeWidth={3} />}</span>
        </button>
        <span className="absolute top-1 right-1.5 hidden items-center group-hover:flex">
          <RowAct label={row.starred ? "Remove star" : "Star"} onClick={() => star(desk, [row])}><Star className={row.starred ? "fill-[#F4B242] text-[#F4B242]" : undefined} /></RowAct>
          <RowAct label={row.unread ? "Mark read" : "Mark unread"} onClick={() => row.unread ? change(desk, "read", [row]) : unread(desk, [row])}>{row.unread ? <MailOpen /> : <Mail />}</RowAct>
          {view !== "TRASH" && <RowAct label="Trash" onClick={() => change(desk, "trash", [row])}><Trash2 /></RowAct>}
          {view !== "DRAFT" && <RowAct label={away(view, [row])} onClick={() => putAway(desk, [row])}>{away(view, [row]) === "Archive" ? <Archive /> : <Inbox />}</RowAct>}
        </span>
      </div>
    </div>
  )
})

const away = (view: string | undefined, rows: MailRow[]) => view !== "TRASH" && view !== "SPAM" && rows.some((row) => inLabel(row, "INBOX")) ? "Archive" : view === "SPAM" ? "Not spam" : "Move to Inbox"

function RowAct({ label, onClick, children }: { label: string; onClick: () => void; children: React.ReactNode }) {
  return <button type="button" tabIndex={-1} aria-label={label} title={label} onClick={onClick} className="grid size-6 place-items-center rounded-md text-muted-foreground outline-none hover:bg-foreground/[0.08] hover:text-foreground [&_svg]:size-3.5">{children}</button>
}

function Bulk({ onLabel }: { onLabel: () => void }) {
  const desk = useDesk()
  const selected = useMail((state) => state.selected)
  const list = useMail((state) => state.list)
  const rows = targets(desk)
  const view = list.view.label
  return (
    <div role="toolbar" aria-label="Selected conversations" className="flex h-9 items-center gap-0.5 rounded-xl bg-foreground/[0.06] pr-1 pl-3">
      <button type="button" className="mr-auto truncate font-medium outline-none focus-visible:underline" title="Select all" onClick={() => desk.select(list.rows.map(mailKey))}><span className="tabular">{selected.size}</span> selected</button>
      {view !== "DRAFT" && <Act label={away(view, rows)} hint="E" onClick={() => putAway(desk)}>{away(view, rows) === "Archive" ? <Archive /> : <Inbox />}</Act>}
      {view !== "TRASH" && <Act label="Trash" hint="#" onClick={() => change(desk, "trash")}><Trash2 /></Act>}
      {view !== "SPAM" && view !== "DRAFT" && <Act label="Spam" hint="!" onClick={() => change(desk, "spam")}><ShieldAlert /></Act>}
      <Act label={rows.every((row) => row.unread) ? "Mark read" : "Mark unread"} hint="⇧U" onClick={() => unread(desk)}>{rows.every((row) => row.unread) ? <MailOpen /> : <Mail />}</Act>
      <Act label="Label" hint="L" onClick={onLabel}><Tag /></Act>
      <Act label="Clear selection" hint="Esc" onClick={() => desk.select([])}><X /></Act>
    </div>
  )
}

function SearchField() {
  const desk = useDesk()
  const text = useMail((state) => state.search)
  const field = useRef<HTMLInputElement>(null)
  const leave = () => field.current?.blur()
  return (
    <InputGroup className="h-9 rounded-xl bg-background/75">
      <InputGroupAddon><Search aria-hidden /></InputGroupAddon>
      <InputGroupInput ref={field} data-mail-search aria-label="Search mail" placeholder="Search mail" autoComplete="off" spellCheck={false} value={text}
        onChange={(e) => desk.search(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.nativeEvent.isComposing) { desk.search(text, true); leave() }
          else if (e.key === "ArrowDown") { e.preventDefault(); leave(); const [row] = desk.snapshot().list.rows; if (row) desk.point(mailKey(row)) }
          else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); if (text) desk.search(""); leave() }
        }} />
      {text && <InputGroupAddon align="inline-end" className="has-[>button]:mr-0"><InputGroupButton size="icon-xs" aria-label="Clear search" onClick={() => desk.search("")}><X /></InputGroupButton></InputGroupAddon>}
    </InputGroup>
  )
}

/** Whatever keeps part of the list from showing, one short line each. */
function Notes({ list }: { list: MailList }) {
  const desk = useDesk()
  const client = useClient()
  const online = useMail((state) => state.online)
  const lines = [
    ...list.waiting.map((account) => ({ key: "w" + account, text: "Reading " + (desk.address(account) ?? "Gmail"), waiting: true as const })),
    ...(online ? list.errors.map(({ account, error }) => ({ key: "e" + account, account, text: [desk.address(account), error].filter(Boolean).join(" · "), out: /signed Remy out/.test(error) })) : list.rows.length ? [{ key: "offline", text: "Offline" }] : []),
  ]
  if (list.view.query && list.loading && list.rows.length) lines.push({ key: "search", text: "Searching Gmail", waiting: true as const })
  return lines.map((line) => (
    <div key={line.key} role="status" className="flex min-h-6 items-center gap-2 pr-1.5 pl-3 text-small text-muted-foreground">
      {"waiting" in line ? <TextShimmer as="span" className="min-w-0 truncate">{line.text}</TextShimmer> : <span className="min-w-0 flex-1 truncate" title={line.text}>{line.text}</span>}
      {"account" in line && (line.out
        ? <Button size="xs" variant="ghost" className="shrink-0 rounded-full" onClick={() => client.connectApp("gmail")}>Reconnect</Button>
        : <Button size="xs" variant="ghost" className="shrink-0 rounded-full" onClick={() => desk.retry(line.account)}>Retry</Button>)}
    </div>
  ))
}

/** Remy's offer to clear out promotions, over the promotions themselves. */
function CleanUp() {
  const { cleanup } = mailInbox(useRemyState())
  if (!cleanup) return null
  const detail = { kind: "suggestion", id: cleanup.id } as const
  return (
    <div className="flex items-center gap-2 pr-1.5 pl-3">
      <span className="min-w-0 flex-1 truncate text-small text-muted-foreground">{cleanup.title}</span>
      <Button data-morph={morphId(detail)} size="xs" variant="pill" className="shrink-0 rounded-full" onClick={() => openDetail(detail)}>{cleanup.offer?.label ?? "Clean up"}</Button>
    </div>
  )
}

/** The inbox as Home last had it, drawn while Mail reads it. Nothing can be done to these rows but open one, which waits for the conversation itself. */
function LastInbox({ rows, now, asked, ask }: { rows: HomeMailRow[]; now: number; asked?: HomeMailRow; ask: (row: HomeMailRow) => void }) {
  const { lines, height } = useMemo(() => linesOf(rows.map((row) => ({ id: row.id, account: row.connection_key ?? "", subject: row.title, at: row.at, people: [], snippet: "", unread: Boolean(row.unread), starred: false, labels: [], messages: [] })), now, true), [rows, now])
  const of = new Map(rows.map((row) => [row.id, row]))
  return (
    <div role="list" aria-busy aria-label="Reading your inbox" className="relative" style={{ height }}>
      {lines.map((line) => {
        if (!line.row) return <h3 key={line.key} className="absolute inset-x-0 px-5.5 pt-2.5 text-meta font-medium text-muted-foreground" style={{ top: line.top, height: line.height }}>{line.heading}</h3>
        const row = of.get(line.row.id)!, name = row.from?.name ?? ""
        return (
          <div key={line.key} role="listitem" data-key={line.key} className="absolute inset-x-0 px-1.5" style={{ top: line.top, height: ROW }}>
            <button type="button" aria-label={[row.unread && "Unread", name, row.title, when(row.at, now)].filter(Boolean).join(", ")} onClick={() => ask(row)}
              className={cn("relative flex h-[68px] w-full items-start gap-2.5 rounded-xl py-2 pr-2.5 pl-4 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/50", asked === row ? "bg-foreground/[0.08] dark:bg-foreground/[0.1]" : "hover:bg-foreground/[0.04]")}>
              {row.unread && <span aria-hidden className="absolute top-[19px] left-[5px] size-1.5 rounded-full bg-blue" />}
              <PersonAvatar person={{ name }} className="mt-px size-7 shrink-0" />
              <span className="min-w-0 flex-1">
                <span className="flex items-baseline gap-1.5">
                  <span dir="auto" className={cn("min-w-0 truncate", row.unread ? "font-semibold" : "text-foreground/85")}>{name}</span>
                  <span className="ml-auto shrink-0 self-center text-meta text-muted-foreground tabular">{when(row.at, now)}</span>
                </span>
                <span dir="auto" className={cn("block truncate", row.unread && "font-medium")}>{row.title}</span>
                <Skeleton className="mt-1.5 h-2.5 w-3/5" />
              </span>
            </button>
          </div>
        )
      })}
    </div>
  )
}

function Blank({ list }: { list: MailList }) {
  const desk = useDesk()
  const online = useMail((state) => state.online)
  if (list.loading) return (
    <div role="status" aria-label="Loading mail" className="space-y-0.5 px-1.5">
      {Array.from({ length: 9 }, (_, i) => (
        <div key={i} className="flex h-[68px] gap-2.5 py-2 pr-2.5 pl-4" style={{ opacity: 1 - i * 0.1 }}>
          <Skeleton className="size-7 rounded-full" />
          <div className="flex-1 space-y-2 pt-0.5"><Skeleton className="h-3 w-2/5" /><Skeleton className="h-3 w-4/5" /><Skeleton className="h-2.5 w-3/5" /></div>
        </div>
      ))}
    </div>
  )
  const folder = FOLDERS.find(([id]) => id === (list.view.label ?? ""))?.[1] ?? "this label"
  const text = !online ? "Offline" : list.error ?? (list.errors.length ? "" : list.view.query ? "Nothing found" : list.sorted === "reply" ? "Nothing to answer" : list.sorted ? "Nothing in " + SORTED[list.sorted] : "Nothing in " + folder)
  if (!text) return null
  return (
    <div role="status" className="flex flex-col items-center gap-2 px-6 pt-[18vh] text-center text-muted-foreground">
      <p>{text}</p>
      {online && list.error && <Button size="sm" variant="outline" className="rounded-full" onClick={() => desk.retry()}><RotateCw /> Retry</Button>}
    </div>
  )
}

export function ConversationList({ onLabel, folders }: { onLabel: () => void; folders?: boolean }) {
  const desk = useDesk()
  const list = useMail((state) => state.list)
  const accounts = useMail((state) => state.accounts)
  const open = useMail((state) => state.open)
  const cursor = useMail((state) => state.cursor)
  const selected = useMail((state) => state.selected)
  const scroller = useRef<HTMLDivElement>(null)
  const now = clock()
  const today = new Date(now).toDateString()
  const { mail } = useRemyState()
  const last = useMemo(() => (mail ?? []).filter((row) => row.app === "gmail" && (!list.account || row.connection_key === list.account)).sort((a, b) => b.at - a.at), [mail, list.account])
  const inbox = list.view.label === "INBOX" && !list.view.query && !list.sorted
  const reading = inbox && list.loading && !list.rows.length && last.length > 0
  const opened = open && mailKey(open)
  /** The row he pressed, and what was open as he did: once he opens or closes something himself, the press is over. */
  const [press, setPress] = useState<{ row: HomeMailRow; over?: string }>()
  const asked = press?.over === opened ? press?.row : undefined
  useEffect(() => {
    if (press && !asked) return setPress(undefined)
    if (!asked || reading) return
    const row = inbox ? conversationOf(desk, asked) : undefined
    // Each mailbox answers for itself, so the one it is in may still be on its way
    if (!row && inbox && list.waiting.some((account) => !asked.connection_key || account === asked.connection_key)) return
    setPress(undefined)
    if (row) desk.go(row)
  }, [press, asked, reading, inbox, list.waiting, desk])
  const { lines, height } = useMemo(() => linesOf(list.rows, clock(), !list.view.query), [list.rows, list.view.query, today])
  const id = desk.listId
  const [view, setView] = useState({ top: desk.scroll.get(id) ?? 0, height: 900 })
  const shown = lines.slice(lineAt(lines, view.top - OVERSCAN), lineAt(lines, view.top + view.height + OVERSCAN) + 1)
  const seen = useRef<{ id: string; at: [string, number][] }>({ id: "", at: [] })
  const known = accounts ?? []
  const both = known.length > 1 && !list.account

  useLayoutEffect(() => {
    const el = scroller.current
    if (!el) return
    const measure = () => setView({ top: el.scrollTop, height: el.clientHeight })
    const size = new ResizeObserver(measure)
    size.observe(el)
    measure()
    return () => size.disconnect()
  }, [])

  /** Mail that arrives or leaves above what he's reading moves the page by as much, so what he's looking at stays put. */
  useLayoutEffect(() => {
    const el = scroller.current
    if (!el) return
    const tops = new Map(lines.map((line) => [line.key, line.top]))
    let top = el.scrollTop
    if (seen.current.id !== id) top = desk.scroll.get(id) ?? 0
    else if (top > 4) {
      const kept = seen.current.at.find(([key]) => tops.has(key))
      if (kept) top += tops.get(kept[0])! - kept[1]
    }
    if (top !== el.scrollTop) {
      el.scrollTop = top
      setView((was) => ({ ...was, top: el.scrollTop }))
    }
    const from = lineAt(lines, el.scrollTop)
    seen.current = { id, at: lines.slice(from, from + 24).filter((line) => line.row).map((line) => [line.key, line.top]) }
  }, [lines, id, desk])

  const scrolled = () => {
    const el = scroller.current!
    desk.scroll.set(id, el.scrollTop)
    const from = lineAt(lines, el.scrollTop)
    seen.current = { id, at: lines.slice(from, from + 24).filter((line) => line.row).map((line) => [line.key, line.top]) }
    setView({ top: el.scrollTop, height: el.clientHeight })
  }

  const spot = cursor ? lines.find((line) => line.key === cursor) : undefined
  const at = useRef<string>(undefined)
  useLayoutEffect(() => {
    const el = scroller.current
    if (!el || !spot || at.current === spot.key) return
    const first = at.current === undefined && desk.scroll.has(id)
    at.current = spot.key
    if (first) return
    if (spot.top < el.scrollTop + HEADING) el.scrollTop = spot.top - HEADING
    else if (spot.top + spot.height > el.scrollTop + el.clientHeight) el.scrollTop = spot.top + spot.height - el.clientHeight + 8
  }, [spot, desk, id])

  const pages = useRef({ id: "", count: 0 })
  if (pages.current.id !== id) pages.current = { id, count: 0 }
  const near = view.top + view.height + 1_200 > height
  const held = list.sorted !== undefined && pages.current.count >= 4 && height < view.height
  useEffect(() => {
    if (!near || held || !list.more || list.loadingMore || list.loading || list.errors.length) return
    pages.current.count++
    desk.more()
  }, [near, held, list, desk])

  return (
    <section aria-label="Conversations" className="flex min-h-0 min-w-0 flex-1 flex-col gap-1.5">
      <FoldersBar folders={folders} />
      <div className="shrink-0 px-1.5">{selected.size ? <Bulk onLabel={onLabel} /> : <SearchField />}</div>
      <Notes list={list} />
      {list.sorted === "promotions" && <CleanUp />}
      <div ref={scroller} data-mail-list onScroll={scrolled} className="relative min-h-0 flex-1 overflow-y-auto overscroll-contain pb-4 [overflow-anchor:none]">
        {lines.length ? (
          <div role="list" className="relative" style={{ height }}>
            {shown.map((line) => line.row ? (
              <Row key={line.key} row={line.row} top={line.top} now={now} accounts={known} view={list.view.label} both={both} desk={desk} current={open !== undefined && mailKey(open) === line.key} cursor={cursor === line.key} selected={selected.has(line.key)} picking={selected.size > 0} />
            ) : <h3 key={line.key} className="absolute inset-x-0 px-5.5 pt-2.5 text-meta font-medium text-muted-foreground" style={{ top: line.top, height: line.height }}>{line.heading}</h3>)}
          </div>
        ) : reading ? <LastInbox rows={last} now={now} asked={asked} ask={(row) => setPress({ row, over: opened })} /> : !list.loadingMore && <Blank list={list} />}
        {list.loadingMore ? <div role="status" aria-label="Loading more" className="grid h-12 place-items-center text-muted-foreground"><Spinner /></div>
          : held && list.more ? <div className="grid h-12 place-items-center"><Button size="xs" variant="ghost" className="rounded-full" onClick={() => { pages.current.count = 0; desk.more() }}>Older</Button></div>
          : lines.length > 0 && !list.more && !list.loading && <p className="pt-4 text-center text-meta text-muted-foreground tabular">{list.rows.length === 1 ? "1 conversation" : list.rows.length.toLocaleString() + " conversations"}</p>}
      </div>
    </section>
  )
}
