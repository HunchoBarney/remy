import { useEffect, useMemo, useRef, useState, type ComponentProps, type FormEvent, type ReactNode } from "react"
import { Camera, ChevronDown, X } from "lucide-react"
import { toast } from "sonner"
import { photoKey } from "@/bridge/contacts"
import { ContactAvatar } from "@/components/contact-list"
import { useDirectory } from "@/components/contact-search"
import { DetailCard } from "@/components/detail-card"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { useWords } from "@/hooks/use-words"
import { clock } from "@/lib/clock"
import { savedId, type Contact } from "@/lib/contacts"
import { months, sayBirthday } from "@/lib/format"
import { peopleIn } from "@/lib/person"
import { squarePicture } from "@/lib/picture"
import { cn } from "@/lib/utils"
import { useClient, useRemyState } from "@/state"
import type { Command, SavedContact } from "@/work/model"
import { useRun, useStore, useWork } from "@/work/store"
import { accountsOf, already, changesOf, draftOf, enough, fieldsFrom, fieldsOf, MAX_ACCOUNTS, MAX_LINE, MAX_VALUES, problems, type ContactEdit, type Field, type Fields } from "./contact-edit"
import { useAreaPlace, type Route } from "./route"

const UNDO_MS = 10_000
/** Where Undo holds what may be the only copy left. */
const ONLY_COPY_MS = 60_000
const FORM = "contact-form"
const two = (n: number) => String(n).padStart(2, "0")
const quiet = "w-full rounded-lg pr-5 text-muted-foreground hover:text-foreground"
const boxed = "w-full rounded-lg border border-input bg-popover pr-6 pl-2.5 text-sm aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40"

/** The last one said about an edit, which the next replaces: taking back an edit of someone since deleted can't work. One that holds someone he deleted stays beside the next. */
let said: string | number | undefined
/** Says it is done, with the way back. It belongs to this home, and stays when Undo didn't get there. */
function useUndo() {
  const run = useRun()
  const { failure } = useStore()
  const client = useClient()
  const say = (words: string, contact: string, undo?: Command, ms = UNDO_MS) => {
    const home = client.state.homeGeneration
    const here = () => client.state.homeGeneration === home
    const holds = undo?.type === "contact.restore"
    const back = async () => {
      if (!undo || !here()) return
      const answer = await run(undo)
      if (!here()) return
      if (answer) client.contacts.select(savedId(contact))
      else if (holds || failure(undo) !== "refused") say(words, contact, undo, ONLY_COPY_MS)
    }
    if (said !== undefined) toast.dismiss(said)
    const off = client.subscribe(() => { if (!here()) { off(); toast.dismiss(id) } })
    const id = toast(words, { duration: ms, onDismiss: off, onAutoClose: off, ...(undo && { action: { label: "Undo", onClick: () => void back() } }) })
    said = holds ? undefined : id
  }
  return say
}

/** Adds someone, or changes someone he saved. What he typed and didn't save is still there when it opens again. */
export function ContactForm({ route, container }: { route: Route; container: HTMLElement | null }) {
  const place = useAreaPlace(route, "contacts")
  const work = useWork()
  const run = useRun()
  const store = useStore()
  const client = useClient()
  const { homeGeneration } = useRemyState()
  const { people, named } = useDirectory()
  const undoable = useUndo()
  /** The form being saved, which may not be the one on screen by the time it is. */
  const [sending, setSending] = useState<string>()
  const [tried, setTried] = useState(false)
  const adding = place.page === "new"
  const at = work.contacts && (adding ? "new:" + (place.id ?? "") : place.page === "edit" && place.id ? place.id : undefined)
  const card = adding ? undefined : work.contacts?.find((c) => c.id === place.id)
  const last = useRef<SavedContact>(undefined)
  if (card) last.current = card
  const kept = card ?? (last.current?.id === place.id ? last.current : undefined)
  const from = adding && place.id ? peopleIn(named).byId.get(place.id) : undefined
  const start: ContactEdit = useMemo(() => ({ set: from ? fieldsFrom(from) : {}, seen: {} }), [from])
  useEffect(() => setTried(false), [at])
  const self = adding ? place.id : place.id && savedId(place.id)
  const words = client.words, box = "contact:" + (at ?? "")
  const [unsaved, put] = useWords<ContactEdit>(box)
  /** What he has typed by now, which may be more than was last drawn. */
  const typed = () => words.get<ContactEdit>(box)
  const edit = unsaved ?? start
  const saving = Boolean(at) && sending === at
  const fields: Fields = useMemo(() => ({ ...fieldsOf(kept), ...edit.set }), [kept, edit])
  const matches = useMemo(() => already(fields, people, self), [fields, people, self])
  const opened = useRef<string>(undefined)
  useEffect(() => {
    const now = (kept && at) || undefined
    if (opened.current === now) return
    opened.current = now
    // A save the window closed on did arrive, so these aren't unsaved any more.
    if (unsaved && kept && !saving && !changesOf(unsaved, kept).changed) put(undefined)
  }, [at, kept, unsaved, saving, put])
  const close = () => route.close({ area: "contacts" })
  if (!at || (!adding && !kept)) return <DetailCard open={false} onOpenChange={() => {}} container={container} layoutId="contact-none" title="" />

  /** Goes on from what he has typed by now, because a picture is ready only later. */
  const set = <K extends Field>(key: K, value: Fields[K]) => {
    const now = typed() ?? start
    put({ ...now, set: { ...now.set, [key]: value }, seen: key in now.set || !kept ? now.seen : { ...now.seen, [key]: kept[key] } })
  }
  const wrong = problems(fields, new Date(clock()).getFullYear())
  const changes = kept && changesOf(edit, kept)
  const ready = enough(fields) && (!changes || changes.changed)
  const here = () => client.state.homeGeneration === homeGeneration

  const save = async (e: FormEvent) => {
    e.preventDefault()
    if (saving || !ready) return
    setTried(true)
    if (Object.keys(wrong).length) return void requestAnimationFrame(() => document.querySelector<HTMLElement>("#" + FORM + " [aria-invalid=true]")?.focus())
    setSending(at)
    const saved = kept ? run({ type: "contact.update", contact: kept.id, set: changes!.set, was: changes!.was }) : add()
    const mine = typed()
    const answer = await saved
    setSending((now) => (now === at ? undefined : now))
    if (!answer || !here()) return
    if (typed() === mine) {
      const { area, page, id } = route.read()
      const open = area === "contacts" && page === place.page && id === place.id
      put(undefined)
      if (open) close()
      if (open && !kept && answer.id) client.contacts.select(savedId(answer.id))
    }
    if (kept) undoable("Contact saved", kept.id, answer.undo)
  }
  /** Adds them once. A first try may have got there without an answer, so it is asked for again, and what he changed since then is a change to it. */
  const add = async () => {
    const sent = edit.sent ?? { contact: draftOf(fields), key: crypto.randomUUID() }
    put({ ...edit, sent })
    const create: Command = { type: "contact.create", contact: sent.contact, key: sent.key }
    const answer = await run(create)
    if (!here()) return
    if (!answer?.id) {
      const now = typed()
      if (now && store.failure(create) === "refused") put({ ...now, sent: undefined })
      return answer
    }
    const photo = store.read().contacts?.find((c) => c.id === answer.id)?.photo
    const { set, was, changed } = changesOf({ set: { ...fields, photo: fields.photo === sent.contact.photo ? photo : fields.photo }, seen: {} }, { emails: [], phones: [], ...sent.contact, id: answer.id, photo })
    return changed ? (await run({ type: "contact.update", contact: answer.id, set, was })) && answer : answer
  }
  const remove = async () => {
    const name = fields.name || fields.company || "contact"
    close()
    const answer = await run({ type: "contact.delete", contact: kept!.id })
    if (!answer || !here()) return
    put(undefined)
    if (answer.unconfirmed) undoable("Remy didn’t confirm that " + name + " was deleted", kept!.id, answer.undo, ONLY_COPY_MS)
    else undoable("Deleted " + name, kept!.id, answer.undo)
  }
  const show = (person: Contact) => { close(); client.contacts.select(person.id) }
  /** The addresses and accounts of someone with this name, which are this person's too. */
  const join = (person: Contact) => {
    const more = <T,>(a: T[], b: T[], key: (v: T) => string) => [...a, ...b.filter((v) => !a.some((w) => key(w) === key(v)))]
    const { emails, phones } = fieldsFrom(person)
    const filled = (rows: Fields["emails"]) => rows.filter((r) => r.value.trim())
    put({
      ...edit, seen: { ...(kept && { emails: kept.emails, phones: kept.phones, accounts: kept.accounts }), ...edit.seen },
      set: { ...edit.set, emails: more(filled(fields.emails), emails!, (v) => v.value.toLowerCase()).slice(0, MAX_VALUES), phones: more(filled(fields.phones), phones!, (v) => v.value).slice(0, MAX_VALUES), accounts: more(fields.accounts, accountsOf(person), String).slice(0, MAX_ACCOUNTS) },
    })
  }
  return (
    <DetailCard open onOpenChange={(open) => !open && close()} container={container} layoutId={adding ? place.id ? "contact-add" : "contact-new" : "contact-edit"} size="sm" title={adding ? "New contact" : "Edit contact"}
      footer={<>
        {!adding && <Button type="button" variant="ghost" className="-ml-2.5 rounded-full px-3.5 text-destructive hover:text-destructive" disabled={saving} onClick={() => void remove()}>Delete contact</Button>}
        <Button type="button" variant="ghost" className="ml-auto rounded-full px-3.5" disabled={saving} onClick={() => { put(undefined); close() }}>Cancel</Button>
        <Button type="submit" form={FORM} className="rounded-full px-3.5" disabled={!ready || saving}>{saving ? "Saving…" : "Save"}</Button>
      </>}>
      <form id={FORM} noValidate onSubmit={(e) => void save(e)}>
        <fieldset disabled={saving} className="space-y-2.5 [&_[data-slot=input]]:bg-popover! [&_[data-slot=textarea]]:bg-popover!">
          <Rows key={at} fields={fields} set={set} kept={kept} wrong={wrong} tried={tried} clash={changes?.clash ?? []} matches={matches} show={show} join={join} />
        </fieldset>
      </form>
    </DetailCard>
  )
}

const Labelled = ({ label, id, children }: { label: ReactNode; id?: string; children: ReactNode }) => (
  <div className="grid grid-cols-[76px_minmax(0,1fr)] items-start gap-x-2">
    {typeof label === "string" ? <label htmlFor={id} className="flex h-8 items-center text-small text-muted-foreground">{label}</label> : label}
    <div className="min-w-0">{children}</div>
  </div>
)
const Select = ({ className, wrap, ...props }: ComponentProps<"select"> & { wrap?: string }) => (
  <span className={cn("relative flex h-8 min-w-0 items-center", wrap)}>
    <select className={cn("h-full min-w-0 appearance-none truncate bg-transparent outline-none focus-visible:ring-2 focus-visible:ring-ring/50", className)} {...props} />
    <ChevronDown aria-hidden className="pointer-events-none absolute right-1.5 size-3 text-muted-foreground" />
  </span>
)
const Note = ({ children, bad }: { children: ReactNode; bad?: boolean }) => <div role="status" className={"flex min-h-7 items-center gap-1 text-small wrap-anywhere " + (bad ? "text-destructive" : "text-muted-foreground")}>{children}</div>
const Small = ({ onClick, children }: { onClick: () => void; children: ReactNode }) => <Button type="button" size="xs" variant="pill" className="shrink-0 rounded-full px-2.5" onClick={onClick}>{children}</Button>

function Rows({ fields, set, kept, wrong, tried, clash, matches, show, join }: {
  fields: Fields
  set: <K extends Field>(key: K, value: Fields[K]) => void
  kept?: SavedContact
  wrong: Record<string, string>
  tried: boolean
  clash: Field[]
  matches: ReturnType<typeof already>
  show: (person: Contact) => void
  join: (person: Contact) => void
}) {
  const { apps } = useRemyState()
  /** Fields he has been in, so nothing is called wrong while he is still typing it. */
  const [left, setLeft] = useState<string[]>([])
  const leave = (key: string) => setLeft((keys) => (keys.includes(key) ? keys : [...keys, key]))
  const bad = (key: string) => ((tried || left.includes(key)) && wrong[key]) || undefined
  const appName = (app: string) => apps.find((a) => a.slug === app)?.name ?? (app === "gmail" ? "Gmail" : app.charAt(0).toUpperCase() + app.slice(1))
  const theirs = kept && fieldsOf(kept)
  const elsewhere = (key: Field) => clash.includes(key) && theirs && (
    <Note>
      <span className="min-w-0 flex-1">Changed on another device{sayField(theirs, key) && <>: <span className="text-foreground">{sayField(theirs, key)}</span></>}</span>
      <Small onClick={() => set(key, theirs[key])}>Use it</Small>
    </Note>
  )
  const { month, day, year } = fields.birthday
  const values = (key: "phones" | "emails", word: string, labels: string[]) => {
    const rows = fields[key]
    const shown = rows.length < MAX_VALUES && (!rows.length || rows.at(-1)!.value.trim()) ? [...rows, { value: "" }] : rows
    const change = (i: number, row: { value: string; label?: string }) => set(key, shown.map((r, at) => (at === i ? row : r)).filter((r, at, all) => at < all.length - 1 || r.value || r.label))
    return <div className="space-y-1.5">
      {shown.map((row, i) => {
        const at = key + ":" + i, name = word + (i ? " " + (i + 1) : "")
        return <Labelled key={i} label={
          i && !row.value && !row.label ? "" : <Select wrap="text-small" aria-label={"Label for " + name.toLowerCase()} className={quiet} value={row.label ?? ""} onChange={(e) => change(i, { value: row.value, ...(e.target.value && { label: e.target.value }) })}>
            <option value="">{word}</option>
            {[...new Set([...labels, ...(row.label ? [row.label] : [])])].map((label) => <option key={label} value={label}>{label.charAt(0).toUpperCase() + label.slice(1)}</option>)}
          </Select>}>
          <div className="flex items-center gap-1">
            <Input aria-label={name} placeholder={i ? "Add " + word.toLowerCase() : undefined} type={key === "phones" ? "tel" : "email"} autoComplete="off" spellCheck={false} maxLength={key === "phones" ? 60 : 254} value={row.value} aria-invalid={bad(at) ? true : undefined}
              onBlur={() => row.value && leave(at)} onChange={(e) => change(i, { ...row, value: e.target.value })} />
            {row.value ? <Button type="button" size="icon-xs" variant="ghost" aria-label={"Remove " + row.value} className="shrink-0 rounded-full text-muted-foreground" onClick={() => { setLeft([]); set(key, rows.filter((_, n) => n !== i)) }}><X /></Button> : <span className="w-6 shrink-0" />}
          </div>
          {bad(at) ? <Note bad>{bad(at)}</Note> : matches.values[at]?.slice(0, 2).map((p) => <Note key={p.ids[0]}><span className="truncate">Also on {p.name}</span><Small onClick={() => show(p)}>Open</Small></Note>)}
        </Labelled>
      })}
      {elsewhere(key) && <Labelled label="">{elsewhere(key)}</Labelled>}
    </div>
  }
  return <>
    <div className="grid grid-cols-[76px_minmax(0,1fr)] items-center gap-x-2 pb-1">
      <Picture fields={fields} kept={kept} set={(photo) => set("photo", photo)} />
      <div className="min-w-0 space-y-1.5 pr-7">
        <Input autoFocus aria-label="Name" placeholder="Name" autoComplete="off" spellCheck={false} maxLength={MAX_LINE} value={fields.name} onChange={(e) => set("name", e.target.value)} />
        {elsewhere("name")}
        <Input aria-label="Job title" placeholder="Job title" autoComplete="off" spellCheck={false} maxLength={MAX_LINE} value={fields.title} onChange={(e) => set("title", e.target.value)} />
        {elsewhere("title")}
        <Input aria-label="Company" placeholder="Company" autoComplete="off" spellCheck={false} maxLength={MAX_LINE} value={fields.company} onChange={(e) => set("company", e.target.value)} />
        {elsewhere("company")}
      </div>
    </div>
    {elsewhere("photo")}
    {matches.named.slice(0, 2).map((p) => {
      const carded = p.mac || p.saved, handle = p.emails[0] ?? p.phones[0] ?? accountsOf(p)[0]?.replace(/^[^:]*:/, "")
      return <Note key={p.ids[0]}>
        <span className="min-w-0 flex-1 truncate">{carded ? <>{p.name} is already in People{p.subtitle && " · " + p.subtitle}</> : <>{p.name} in {appName(p.apps[0] ?? "")} · {handle}</>}</span>
        {carded ? <Small onClick={() => show(p)}>Open</Small> : <Small onClick={() => join(p)}>Same person</Small>}
      </Note>
    })}
    {values("phones", "Phone", ["mobile", "home", "work", "main"])}
    {values("emails", "Email", ["home", "work"])}
    {fields.accounts.map((account) => {
      const [app, ...handle] = account.split(":")
      return <Labelled key={account} label={appName(app)}>
        <div className="flex h-8 items-center gap-1 text-sm"><span className="min-w-0 flex-1 truncate pl-2.5">{handle.join(":")}</span>
          <Button type="button" size="icon-xs" variant="ghost" aria-label={"Remove " + handle.join(":")} className="shrink-0 rounded-full text-muted-foreground" onClick={() => set("accounts", fields.accounts.filter((a) => a !== account))}><X /></Button></div>
      </Labelled>
    })}
    {elsewhere("accounts")}
    <Labelled label="Birthday" id="contact-month">
      <div className="flex gap-1.5" onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) leave("birthday") }}>
        <Select wrap="flex-1" id="contact-month" aria-label="Birthday month" aria-invalid={bad("birthday") ? true : undefined} className={cn(boxed, !month && "text-muted-foreground")} value={month} onChange={(e) => set("birthday", { ...fields.birthday, month: e.target.value })}>
          <option value="">Month</option>{months.map((m, i) => <option key={m} value={two(i + 1)}>{m}</option>)}
        </Select>
        <Select wrap="w-18" aria-label="Birthday day" aria-invalid={bad("birthday") ? true : undefined} className={cn(boxed, !day && "text-muted-foreground")} value={day} onChange={(e) => set("birthday", { ...fields.birthday, day: e.target.value })}>
          <option value="">Day</option>{Array.from({ length: 31 }, (_, i) => <option key={i} value={two(i + 1)}>{i + 1}</option>)}
        </Select>
        <Input aria-label="Birthday year" placeholder="Year" inputMode="numeric" autoComplete="off" maxLength={4} aria-invalid={bad("birthday") ? true : undefined} className="w-18" value={year} onChange={(e) => set("birthday", { ...fields.birthday, year: e.target.value.replace(/\D/g, "") })} />
        <span className="-ml-0.5 w-6 shrink-0" />
      </div>
      {bad("birthday") && <Note bad>{bad("birthday")}</Note>}
      {elsewhere("birthday")}
    </Labelled>
    {([["address", "Address", 500], ["notes", "Notes", 4000]] as const).map(([key, label, max]) => (
      <Labelled key={key} label={label} id={"contact-" + key}>
        <div className="flex gap-1"><Textarea id={"contact-" + key} className="max-h-48 min-h-14 resize-none" maxLength={max} value={fields[key]} onChange={(e) => set(key, e.target.value)} /><span className="w-6 shrink-0" /></div>
        {elsewhere(key)}
      </Labelled>
    ))}
  </>
}

/** What a field says now, in words. */
function sayField(f: Fields, key: Field) {
  if (key === "photo") return ""
  if (key === "birthday") return sayBirthday(draftOf(f).birthday)
  const value = f[key] as string | { value: string }[] | string[]
  return typeof value === "string" ? value : value.map((v) => (typeof v === "string" ? v.replace(/^[^:]*:/, "") : v.value)).join(", ")
}

function Picture({ fields, kept, set }: { fields: Fields; kept?: SavedContact; set: (photo?: string) => void }) {
  const { contacts, people, photos } = useDirectory()
  const file = useRef<HTMLInputElement>(null)
  const [error, setError] = useState(false)
  const person = kept && peopleIn(people).byId.get(savedId(kept.id))
  useEffect(() => { if (person) contacts.loadPicture(person) }, [contacts, person])
  const picture = typeof fields.photo === "string" ? fields.photo : fields.photo && person ? photos[photoKey(person) ?? ""] : undefined
  const name = fields.name.trim() || fields.company.trim()
  /** The latest he chose while this form is open. */
  const latest = useRef(0)
  useEffect(() => () => { latest.current++ }, [])
  const choose = async (chosen?: File) => {
    if (!chosen) return
    const mine = ++latest.current
    setError(false)
    const made = await squarePicture(chosen).catch(() => undefined)
    if (mine !== latest.current) return
    if (made) set(made)
    else setError(true)
  }
  return (
    <div className="flex shrink-0 flex-col items-start gap-0.5">
      <button type="button" aria-label={fields.photo ? "Change picture" : "Add picture"} onClick={() => file.current?.click()} className="group/picture relative rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring/60">
        {picture || name ? <ContactAvatar person={{ name, company: !fields.name.trim() } as Contact} photo={picture} className="size-16 rounded-full [&_[data-slot=avatar-fallback]]:text-xl" />
          : <span className="block size-16 rounded-full bg-foreground/[0.07]" />}
        <span className={cn("absolute grid place-items-center rounded-full", picture || name ? "right-0 bottom-0 size-6 border bg-popover text-foreground" : "inset-0 text-muted-foreground group-hover/picture:text-foreground")}><Camera aria-hidden className={picture || name ? "size-3.5" : "size-5"} strokeWidth={1.75} /></span>
      </button>
      {fields.photo !== undefined && <Small onClick={() => set(undefined)}>Remove</Small>}
      {error && <span role="status" className="text-center text-meta text-destructive">Can’t use that picture</span>}
      <input ref={file} hidden type="file" accept="image/*" aria-label="Picture" onChange={(e) => { void choose(e.target.files?.[0]); e.target.value = "" }} />
    </div>
  )
}
