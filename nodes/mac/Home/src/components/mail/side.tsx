import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react"
import { Archive, BadgeAlert, CalendarRange, ChevronRight, CornerUpLeft, FileText, Hourglass, Inbox, Mail, Mails, Megaphone, PanelLeft, Plus, Receipt, RefreshCw, Send, ShieldAlert, Sparkles, Star, Trash2, UsersRound, type LucideIcon } from "lucide-react"
import { RemyMark } from "@/components/remy-mark"
import { Button } from "@/components/ui/button"
import { NewButton } from "@/components/new-button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import type { Aside, Sorted } from "@/bridge/mail"
import type { MailAccount, MailChange, MailLabel, MailRow } from "@/lib/mail"
import { showMailFolders, useMailFolders } from "@/lib/mail-folders"
import { FOLDERS, labelColor, leaf, SORTED } from "@/lib/mail-words"
import { cn } from "@/lib/utils"
import { useClient, useRemyState } from "@/state"
import { change, dragging, moveTo, toInbox, toList } from "./actions"
import { ASIDES, useAsides } from "./asides"
import { useDesk, useMail } from "./use-mail"

const icons: Record<string, LucideIcon> = { INBOX: Inbox, STARRED: Star, SENT: Send, DRAFT: FileText, "": Archive, SPAM: ShieldAlert, TRASH: Trash2 }
const drops: Record<string, MailChange> = { INBOX: "inbox", STARRED: "star", "": "archive", SPAM: "spam", TRASH: "trash" }
const sorts: Record<Sorted, LucideIcon> = { reply: CornerUpLeft, matters: BadgeAlert, people: UsersRound, plans: CalendarRange, bills: Receipt, updates: RefreshCw, promotions: Megaphone }
const besides: Record<Aside, LucideIcon> = { owed: Hourglass, remy: Sparkles, outlook: Mail }

function Place({ icon, label, count, more, active, onOpen, onDrop, takes, depth = 0, lead, title, total, quiet, broken }: {
  icon: ReactNode; label: string; count?: number; /** Whether there may be more than `count`. */ more?: boolean; active: boolean; onOpen: () => void; onDrop?: (rows: MailRow[]) => void; takes?: (row: MailRow) => boolean; depth?: number; lead?: ReactNode; title?: string; total?: boolean; quiet?: boolean; broken?: boolean
}) {
  const carried = useSyncExternalStore(dragging.subscribe, dragging.get, dragging.get)
  const desk = useDesk()
  const [over, setOver] = useState(false)
  const able = onDrop !== undefined && carried.length > 0 && (!takes || carried.every(takes))
  return (
    <div className="relative">
      <button type="button" onClick={() => { onOpen(); if (active) toList(desk) }} aria-current={active ? "page" : undefined} title={title ?? label} aria-label={count ? `${label}, ${count}${more ? " or more" : ""}${total ? "" : " unread"}` : label}
        onDragOver={(e) => { if (able) { e.preventDefault(); setOver(true) } }} onDragLeave={() => setOver(false)}
        onDrop={(e) => { e.preventDefault(); setOver(false); if (able) onDrop(carried); dragging.set([]) }}
        className={cn("flex h-[30px] w-full items-center gap-2.5 rounded-lg pr-2.5 pl-3 text-left text-body outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/60",
          active ? cn("font-medium text-sidebar-foreground", !quiet && "bg-sidebar-accent") : "text-sidebar-foreground/80 hover:bg-sidebar-accent/60",
          broken && "pr-[82px]", carried.length > 0 && !able && "opacity-40", over && "bg-blue/15 shadow-[inset_0_0_0_1.5px_var(--ring)]")}
        style={depth ? { paddingLeft: 12 + depth * 14 } : undefined}>
        {icon}
        <span className="min-w-0 flex-1 truncate">{label}</span>
        {count ? <span className="text-small text-muted-foreground tabular">{count.toLocaleString()}{more && "+"}</span> : null}
      </button>
      {lead}
    </div>
  )
}

const Heading = ({ children }: { children: ReactNode }) => <h3 className="mt-4 mb-1 flex items-center gap-1.5 truncate px-3 text-small font-medium text-muted-foreground">{children}</h3>

type Branch = { name: string; label?: MailLabel; inside: Branch[] }
function tree(labels: MailLabel[]): Branch[] {
  const top: Branch[] = []
  for (const label of [...labels].sort((a, b) => a.name.localeCompare(b.name))) {
    let level = top, path = ""
    const parts = label.name.split("/")
    parts.forEach((part, i) => {
      path = path ? path + "/" + part : part
      let branch = level.find((one) => one.name === path)
      if (!branch) level.push(branch = { name: path, inside: [] })
      if (i === parts.length - 1) branch.label = label
      level = branch.inside
    })
  }
  return top
}

/** Labels he folded away, for as long as Home is open. */
const folded = new Set<string>()

function Labels({ account, branches, depth = 0 }: { account: MailAccount; branches: Branch[]; depth?: number }) {
  const desk = useDesk()
  const list = useMail((state) => state.list)
  const aside = useMail((state) => state.aside)
  const [, redraw] = useState(0)
  return branches.map((branch) => {
    const { label } = branch
    const id = account.key + ":" + branch.name
    const shut = folded.has(id)
    const active = !aside && label !== undefined && list.account === account.key && list.view.label === label.id && !list.view.query
    const flip = () => { shut ? folded.delete(id) : folded.add(id); redraw((n) => n + 1) }
    return (
      <div key={branch.name}>
        <Place depth={depth} active={active} label={leaf(branch.name)} title={branch.name} count={label && desk.unread(label.id, account.key)}
          icon={<span aria-hidden className="mx-1 size-2 shrink-0 rounded-[3px]" style={{ background: labelColor(branch.name) }} />}
          onOpen={() => label ? desk.open({ label: label.id }, account.key) : flip()}
          onDrop={label && ((rows) => moveTo(desk, label.id, rows))} takes={(row) => row.account === account.key}
          lead={branch.inside.length > 0 && (
            <button type="button" aria-label={(shut ? "Show labels in " : "Hide labels in ") + leaf(branch.name)} aria-expanded={!shut} onClick={flip} className="absolute top-[7px] grid size-4 place-items-center rounded text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60" style={{ left: -3 + depth * 14 }}>
              <ChevronRight className={cn("size-3 transition-transform", !shut && "rotate-90")} />
            </button>
          )} />
        {!shut && branch.inside.length > 0 && <Labels account={account} branches={branch.inside} depth={depth + 1} />}
      </div>
    )
  })
}

/** Whether he has More open, for as long as Home is. */
let more = false

/** Mail's folders, all in one list: the mailbox, the ones he uses all day, and the rest under More. `kept` when the app around Mail shows and hides them. */
export function MailSide({ kept }: { kept?: boolean }) {
  const desk = useDesk()
  const client = useClient()
  const another = useRemyState().features.includes("core.v1")
  const shows = useMailFolders()
  const on = useMail((state) => state.on)
  const accounts = useMail((state) => state.accounts)
  const mailbox = useMail((state) => state.mailbox)
  const list = useMail((state) => state.list)
  const aside = useMail((state) => state.aside)
  const asides = useAsides()
  const [open, setOpen] = useState(more)
  const sorting = useMail((_, desk) => desk.sorting())
  const read = useMail((state) => state.list.rows.length > 0)
  useEffect(() => { if (read) desk.readDrafts() }, [desk, read, mailbox])
  if (!on || !accounts?.length || (!shows && !kept)) return null
  const plain = !aside && !list.view.query && !list.sorted
  const shown = mailbox ? accounts.filter((account) => account.key === mailbox) : accounts
  const drafts = desk.drafts()
  const flip = () => { more = !open; setOpen(more) }
  const folder = ([id, label]: (typeof FOLDERS)[number]) => {
    const Icon = icons[id]
    const drop = drops[id]
    return <Place key={label} label={label} active={plain && (list.view.label ?? "") === id} icon={<Icon aria-hidden className="size-4 shrink-0" strokeWidth={1.75} />} total={id === "DRAFT"}
      count={id === "DRAFT" ? drafts.rows.length : id === "INBOX" || id === "SPAM" ? desk.unread(id, mailbox) : undefined} onOpen={() => desk.open(id ? { label: id } : {}, mailbox)} onDrop={drop && ((rows) => id === "INBOX" ? toInbox(desk, rows) : change(desk, drop, rows))} />
  }
  const sorted = (id: Sorted, { count, more }: { count?: number; more?: boolean } = {}) => {
    const Icon = sorts[id]
    const active = !aside && list.sorted === id && !list.view.query
    return <Place key={id} label={SORTED[id]} count={count} more={more} total active={active} icon={<Icon aria-hidden className="size-4 shrink-0" strokeWidth={1.75} />} onOpen={() => desk.open({ label: "INBOX" }, mailbox, id)} />
  }
  const beside = (id: Aside) => {
    const Icon = besides[id], count = asides[id].length
    return (count > 0 || aside === id) && <Place key={id} label={ASIDES[id]} count={count} total active={aside === id} icon={<Icon aria-hidden className="size-4 shrink-0" strokeWidth={1.75} />} onOpen={() => desk.beside(id)} />
  }
  const [inbox, starred, sent, draft, all, ...bins] = FOLDERS
  return (
    <nav aria-label="Mail" className="flex h-full min-h-0 flex-col overflow-y-auto px-2 pt-1 pb-4 scrollbar-none">
      <div className="mb-3 flex shrink-0 items-center gap-1">
        <NewButton label="Compose" className="w-auto min-w-0 flex-1 shrink" onClick={() => desk.write()} />
        {!kept && <Tooltip>
          <TooltipTrigger asChild><Button data-mail-folders size="icon" variant="ghost" aria-label="Hide folders" aria-expanded className="rounded-full text-muted-foreground" onClick={() => showMailFolders(false)}><PanelLeft /></Button></TooltipTrigger>
          <TooltipContent side="bottom" sideOffset={4}>Hide folders</TooltipContent>
        </Tooltip>}
      </div>
      {accounts.length > 1 && (
        <div className="mb-3">
          <Place quiet active={!mailbox} label="All mailboxes" icon={<Mails aria-hidden className="size-4 shrink-0" strokeWidth={1.75} />} onOpen={() => desk.pick(undefined)} />
          {accounts.map((account) => {
            const reconnect = /signed Remy out/.test(account.error ?? "")
            const address = desk.address(account.key) ?? "Gmail"
            return (
              <Place quiet key={account.key} active={mailbox === account.key} label={address} broken={account.error !== undefined} count={account.error ? undefined : desk.unread("INBOX", account.key)} onOpen={() => desk.pick(account.key)}
                icon={<Mail aria-hidden className="size-4 shrink-0" strokeWidth={1.75} />}
                lead={account.error && <button type="button" title={account.error} aria-label={`${reconnect ? "Reconnect" : "Retry"} ${address}`} className="absolute top-[5px] right-1.5 rounded-full px-1.5 text-small font-medium text-coral outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/60" onClick={() => reconnect ? client.connectApp("gmail") : desk.retry(account.key)}>{reconnect ? "Reconnect" : "Retry"}</button>} />
            )
          })}
        </div>
      )}
      {folder(inbox)}
      {sorted("reply", sorting.find(({ id }) => id === "reply"))}
      {(["owed", "remy", "outlook"] as const).map(beside)}
      {[sent, draft, all].map(folder)}
      <button type="button" aria-expanded={open} onClick={flip} className="mt-1 flex h-[30px] w-full shrink-0 items-center gap-2.5 rounded-lg pr-2.5 pl-3 text-left text-body text-muted-foreground outline-none transition-colors hover:bg-sidebar-accent/60 focus-visible:ring-2 focus-visible:ring-ring/60">
        <ChevronRight aria-hidden className={cn("size-4 shrink-0 transition-transform", open && "rotate-90")} strokeWidth={1.75} />More
      </button>
      {open && (
        <>
          {[starred, ...bins].map(folder)}
          {another && <Place quiet active={false} label="Add another account" icon={<Plus aria-hidden className="size-4 shrink-0" strokeWidth={1.75} />} onOpen={() => client.connectApp("gmail", true)} />}
          {sorting.some(({ id }) => id !== "reply") && (
            <section aria-label="Sorted by Remy">
              <Heading><RemyMark size={13} blink={false} />Remy</Heading>
              {sorting.map((part) => part.id !== "reply" && sorted(part.id, part))}
            </section>
          )}
          {shown.map((account) => {
            const own = account.labels.filter((label) => label.kind === "user")
            return own.length > 0 && (
              <section key={account.key} aria-label={"Labels in " + (account.address ?? "Gmail")}>
                <Heading><span className="truncate">{shown.length > 1 ? account.address : "Labels"}</span></Heading>
                <Labels account={account} branches={tree(own)} />
              </section>
            )
          })}
        </>
      )}
    </nav>
  )
}
