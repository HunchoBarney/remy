import { useEffect, useRef, useState, useSyncExternalStore } from "react"
import { Archive, Clock3, CornerUpLeft, FileText, Inbox, Mails, Paperclip, PenLine, Send, SquarePen, Star, Tag, Trash2 } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { PersonAvatar } from "@/components/person"
import { clock as timeOf, dayLabel } from "@/lib/format"
import { cn } from "@/lib/utils"
import { useWork } from "@/work/store"
import { agentOf, Face, useMinute } from "@/next/bits"
import { Side, SideGroup, SideItem } from "@/next/side"
import { boxes, change, inBox, newest, reply, show, sorts, useMail, write, type Mail } from "./mail-store"

const when = (at: number, now: number) => dayLabel(at, now) === "Today" ? timeOf(at) : dayLabel(at, now)
const accounts = [{ id: "me", label: "karan@example.com" }, { id: "work", label: "hello@remy.example" }]

export function MailSide() {
  const { mails, place } = useMail()
  const count = (box: string, only: (m: Mail) => boolean = () => true) => mails.filter(inBox(box, place.account)).filter(only).length || undefined
  const item = (box: string, label: string, icon: typeof Inbox, n?: number) => <SideItem key={box} icon={icon} label={label} count={n} strong={box === "inbox" && Boolean(n)} current={place.box === box} onClick={() => show({ box, id: undefined })} />
  const labels = [...new Set(mails.flatMap((m) => m.labels ?? []))]
  return (
    <Side label="Mail">
      <div className="mb-2 flex items-center gap-1 pl-2.5"><span className="flex-1 font-heading text-[14px] font-semibold tracking-[-0.01em]">Mail</span><Button variant="ghost" size="icon-sm" aria-label="New message" title="New message (C)" onClick={() => compose.set(true)}><SquarePen /></Button></div>
      {item("inbox", "Inbox", Inbox, count("inbox", (m) => Boolean(m.unread)))}
      {item("reply", "Needs a reply", CornerUpLeft, count("reply"))}
      {item("waiting", "Waiting on them", Clock3, count("waiting"))}
      {item("starred", "Starred", Star)}
      {item("drafts", "Drafts", PenLine, count("drafts"))}
      {item("sent", "Sent", Send)}
      {item("all", "All mail", Mails)}
      <SideGroup title="Sorted by Remy">{sorts.map((s) => <SideItem key={s.sort} lead={<span className="grid size-4 place-items-center"><span className={cn("size-2 rounded-full", { people: "bg-blue", money: "bg-lime-600", travel: "bg-[#4CCCE0]", receipts: "bg-[#F4B242]", newsletters: "bg-pink", updates: "bg-[#B284FF]" }[s.sort])} /></span>} label={s.label} count={count("sort:" + s.sort)} current={place.box === "sort:" + s.sort} onClick={() => show({ box: "sort:" + s.sort, id: undefined })} />)}</SideGroup>
      {labels.length > 0 && <SideGroup title="Labels">{labels.map((l) => <SideItem key={l} icon={Tag} label={l} current={place.box === "label:" + l} onClick={() => show({ box: "label:" + l, id: undefined })} />)}</SideGroup>}
      <SideGroup title="Accounts">{accounts.map((a) => <SideItem key={a.id} lead={<img src="https://logos.composio.dev/api/gmail" alt="" className="size-4" />} label={a.label} current={place.account === a.id} onClick={() => show({ account: place.account === a.id ? "" : a.id, id: undefined })} />)}</SideGroup>
    </Side>
  )
}

function Row({ mail, on, now }: { mail: Mail; on: boolean; now: number }) {
  const ref = useRef<HTMLButtonElement>(null)
  useEffect(() => { if (on) ref.current?.scrollIntoView({ block: "nearest" }) }, [on])
  const last = mail.messages[mail.messages.length - 1]
  const who = [...mail.messages].reverse().find((m) => !m.you)?.from ?? (mail.to ? "To " + mail.to : "You")
  return (
    <button ref={ref} role="option" aria-selected={on} onClick={() => { show({ id: mail.id }); if (mail.unread) change(mail.id, { unread: false }) }} className={cn("relative flex w-full gap-2.5 rounded-xl py-2 pr-3 pl-4 text-left outline-none transition-colors duration-75 hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring/50", on && "bg-muted! ")}>
      {mail.unread && <span role="img" aria-label="Unread" className="absolute top-[17px] left-1 size-[7px] rounded-full bg-blue" />}
      <PersonAvatar person={{ name: who }} size="sm" className="mt-0.5" />
      <span className="min-w-0 flex-1">
        <span className="flex items-baseline gap-2"><span className={cn("min-w-0 flex-1 truncate text-body", mail.unread ? "font-semibold" : "font-medium")}>{who}{mail.messages.length > 1 && <span className="ml-1 font-normal text-faint tabular">{mail.messages.length}</span>}</span>{mail.starred && <Star className="size-3 shrink-0 self-center fill-[#F4B242] text-[#F4B242]" />}<span className="shrink-0 text-meta text-muted-foreground tabular">{when(last.at, now)}</span></span>
        <span className={cn("block truncate text-body", !mail.unread && "text-foreground/85")}>{mail.subject}</span>
        <span className="mt-px flex items-center gap-2 text-small text-muted-foreground"><span className="min-w-0 flex-1 truncate">{last.text.replace(/\s+/g, " ")}</span>{mail.draft && <PenLine aria-label="Draft ready" className="size-3 shrink-0" />}{mail.chip && <span className={cn("shrink-0 rounded-full border px-1.5 text-meta tabular", mail.late ? "border-coral/40 text-coral" : "text-muted-foreground")}>{mail.chip}</span>}</span>
      </span>
    </button>
  )
}

/** Words he typed and hasn't sent, by conversation, so looking at another never loses them. */
const unsent = new Map<string, string>()
function Reading({ mail, now }: { mail: Mail; now: number }) {
  const work = useWork()
  const [text, setText] = useState(unsent.get(mail.id) ?? mail.draft ?? "")
  const [by, setBy] = useState(unsent.has(mail.id) ? "me" : mail.by)
  const drafted = useRef(mail.draft)
  const [older, setOlder] = useState(false)
  const box = useRef<HTMLTextAreaElement>(null)
  useEffect(() => { if (mail.draft !== undefined && mail.draft !== drafted.current) { unsent.delete(mail.id); setText(mail.draft); setBy(mail.by) } drafted.current = mail.draft }, [mail.id, mail.draft, mail.by])
  const who = [...mail.messages].reverse().find((m) => !m.you)?.from ?? "them"
  const send = () => {
    if (!text.trim()) return
    const kept = { draft: mail.draft, reply: mail.reply, chip: mail.chip, messages: mail.messages }
    unsent.delete(mail.id)
    reply(mail.id, text.trim())
    setText("")
    toast("Sent to " + who, { action: { label: "Undo", onClick: () => { change(mail.id, kept); setText(text) } } })
  }
  const shown = older || mail.messages.length < 4 ? mail.messages : mail.messages.slice(-2)
  const drafter = by && by !== "me" ? agentOf(work, by) : undefined
  return (
    <article aria-label={mail.subject} className="flex h-full min-w-0 flex-col">
      <header className="flex shrink-0 items-start gap-3 px-6 pt-1 pb-3">
        <h2 className="min-w-0 flex-1 text-[19px] leading-6 font-semibold tracking-[-0.015em] text-pretty">{mail.subject}</h2>
        <div className="flex shrink-0 text-muted-foreground">
          <Button size="icon-sm" variant="ghost" aria-label="Star" title="Star (S)" onClick={() => change(mail.id, { starred: !mail.starred })}><Star className={mail.starred ? "fill-[#F4B242] text-[#F4B242]" : ""} /></Button>
          <Button size="icon-sm" variant="ghost" aria-label="Archive" title="Archive (E)" onClick={() => archive(mail)}><Archive /></Button>
          <Button size="icon-sm" variant="ghost" aria-label="Delete" title="Delete" onClick={() => archive(mail)}><Trash2 /></Button>
        </div>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto px-6 pb-4">
        {mail.gist && <div className="mb-4 flex gap-2.5 rounded-card bg-muted/60 px-3 py-2.5"><Face agent={agentOf(work, "remy")} size={18} className="mt-px" /><div className="min-w-0 flex-1 text-body text-pretty"><p>{mail.gist}</p></div></div>}
        {!older && mail.messages.length > shown.length && <Button size="xs" variant="ghost" className="mb-2 text-muted-foreground" onClick={() => setOlder(true)}>{mail.messages.length - shown.length} earlier</Button>}
        {shown.map((m, i) => (
          <section key={m.at + m.from} aria-label={m.from} className={cn("py-3", i > 0 && "border-t")}>
            <div className="mb-2 flex items-center gap-2.5"><PersonAvatar person={{ name: m.you ? "Karan" : m.from }} size="sm" /><span className="min-w-0 flex-1 truncate text-body"><span className="font-semibold">{m.from}</span> <span className="text-small text-muted-foreground">{m.you ? "" : m.email}</span></span><span className="text-small text-muted-foreground tabular">{when(m.at, now)}</span></div>
            <p className="max-w-[62ch] text-[14px] leading-[21px] whitespace-pre-wrap select-text">{m.text}</p>
            {m.files?.map((f) => <span key={f.name} className="mt-3 inline-flex items-center gap-2.5 rounded-card border bg-card px-3 py-2 text-body"><FileText className="size-5 text-coral" strokeWidth={1.5} /><span><span className="block font-medium">{f.name}</span><span className="block text-meta text-muted-foreground">{f.size}</span></span></span>)}
          </section>
        ))}
      </div>
      <div className="shrink-0 px-6 pb-4">
        <div data-clear className="rounded-2xl border bg-card shadow-[0_1px_2px_rgb(0_0_0/0.04)] focus-within:border-ring/50 focus-within:shadow-[0_0_0_3px_rgb(80_126_236/0.14)]">
          <div className="flex h-8 items-center gap-1.5 px-3.5 pt-1 text-small text-muted-foreground"><CornerUpLeft className="size-3.5" /> {who}{drafter && text && <span className="ml-auto flex items-center gap-1.5"><Face agent={drafter} size={15} /> {drafter.name}’s draft</span>}</div>
          <textarea ref={box} data-mail-reply aria-label={"Reply to " + who} placeholder="Write a reply" value={text} rows={1} onChange={(e) => { unsent.set(mail.id, e.target.value); setText(e.target.value); setBy("me") }} onKeyDown={(e) => { if (e.key === "Enter" && e.metaKey) { e.preventDefault(); send() } if (e.key === "Escape") e.currentTarget.blur() }} className="field-sizing-content max-h-48 min-h-9 w-full resize-none bg-transparent px-3.5 py-1.5 text-[14px] leading-[20px] outline-none placeholder:text-faint" />
          <div className="flex items-center gap-1 px-2 pb-2"><Button size="icon-sm" variant="ghost" aria-label="Attach" className="text-muted-foreground"><Paperclip /></Button><span className="flex-1" />{text && <Button size="sm" variant="ghost" className="rounded-full text-muted-foreground" onClick={() => { unsent.delete(mail.id); setText(""); change(mail.id, { draft: undefined }) }}>Discard</Button>}<Button size="sm" className="rounded-full px-3.5" disabled={!text.trim()} onClick={send} title="Send (⌘↩)">Send</Button></div>
        </div>
      </div>
    </article>
  )
}

/** Whether a new message is open. */
const compose = (() => {
  let open = false
  const listeners = new Set<() => void>()
  return { set: (on: boolean) => { open = on; listeners.forEach((l) => l()) }, use: () => useSyncExternalStore((l) => { listeners.add(l); return () => { listeners.delete(l) } }, () => open) }
})()
function Compose() {
  const open = compose.use()
  const [to, setTo] = useState("")
  const [subject, setSubject] = useState("")
  const [text, setText] = useState("")
  const line = "h-9 w-full border-b bg-transparent text-body outline-none placeholder:text-faint"
  const send = () => {
    if (!to.trim() || !text.trim()) return
    write(to.trim(), subject.trim() || "No subject", text.trim())
    setTo(""); setSubject(""); setText("")
    compose.set(false)
    toast("Sent to " + to.trim())
  }
  return (
    <Dialog open={open} onOpenChange={compose.set}>
      <DialogContent className="sm:max-w-[600px]" onKeyDown={(e) => { if (e.key === "Enter" && e.metaKey) { e.preventDefault(); send() } }}>
        <DialogTitle>New message</DialogTitle>
        <div>
          <input autoFocus aria-label="To" placeholder="To" value={to} onChange={(e) => setTo(e.target.value)} className={line} />
          <input aria-label="Subject" placeholder="Subject" value={subject} onChange={(e) => setSubject(e.target.value)} className={line} />
          <textarea aria-label="Message" placeholder="Message" value={text} onChange={(e) => setText(e.target.value)} className="mt-3 min-h-48 w-full resize-none bg-transparent text-[14px] leading-[21px] outline-none placeholder:text-faint" />
        </div>
        <div className="flex justify-end"><Button size="sm" className="rounded-full px-4" disabled={!to.trim() || !text.trim()} onClick={send} title="Send (⌘↩)">Send</Button></div>
      </DialogContent>
    </Dialog>
  )
}

function archive(mail: Mail) {
  const was = mail.box
  change(mail.id, { box: "archive" })
  toast("Archived", { action: { label: "Undo", onClick: () => change(mail.id, { box: was }) } })
}

export function MailMain({ active }: { active: () => boolean }) {
  const { mails, place } = useMail()
  const now = useMinute()
  const [query, setQuery] = useState("")
  const q = query.trim().toLowerCase()
  const list = mails.filter(inBox(place.box, place.account)).filter((m) => !q || (m.subject + m.messages.map((x) => x.from + x.text).join(" ")).toLowerCase().includes(q)).sort((a, b) => newest(b) - newest(a))
  const at = Math.max(0, list.findIndex((m) => m.id === place.id))
  const open = mails.find((m) => m.id === place.id) ?? list[0]
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!active() || e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented || (e.target as HTMLElement).closest("input, textarea, [role=dialog], [cmdk-root]")) return
      const step = (by: number) => { const next = list[Math.min(list.length - 1, Math.max(0, at + by))]; if (next) { show({ id: next.id }); if (next.unread) change(next.id, { unread: false }) } }
      const keys: Record<string, () => void> = { j: () => step(1), ArrowDown: () => step(1), k: () => step(-1), ArrowUp: () => step(-1), e: () => { if (open) { step(at === list.length - 1 ? -1 : 1); archive(open) } }, s: () => open && change(open.id, { starred: !open.starred }), u: () => open && change(open.id, { unread: !open.unread }), c: () => compose.set(true), r: () => document.querySelector<HTMLTextAreaElement>("[data-mail-reply]")?.focus() }
      if (!keys[e.key]) return
      e.preventDefault()
      keys[e.key]()
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  })
  return (
    <div className="grid h-full min-h-0 grid-cols-[minmax(280px,36%)_minmax(0,1fr)] grid-rows-[minmax(0,1fr)]">
      <div className="flex min-h-0 flex-col">
        <input type="search" aria-label="Search mail" placeholder={"Search " + (boxes[place.box] ? "mail" : "here")} value={query} onChange={(e) => setQuery(e.target.value)} className="mx-3 mb-2 h-8 shrink-0 rounded-lg bg-foreground/[0.05] px-3 text-body outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring/50" />
        <div role="listbox" aria-label="Conversations" className="min-h-0 flex-1 overflow-y-auto px-2 pb-6">
          {list.map((m) => <Row key={m.id} mail={m} on={open?.id === m.id} now={now} />)}
          {!list.length && <p className="px-4 py-2 text-body text-muted-foreground">{q ? "No matches" : "Nothing here"}</p>}
        </div>
      </div>
      {open ? <Reading key={open.id} mail={open} now={now} /> : <div />}
      <Compose />
    </div>
  )
}
