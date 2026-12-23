import { useState, type ReactNode } from "react"
import { Check, ChevronDown, Copy, Mail, MessageCircle, Phone, Users, Video, type LucideIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import type { ChatMessage } from "@/bridge/types"
import { callPerson, dialable, emailable, emailPerson, messagePerson } from "@/lib/call"
import { emailKey, phoneKey, type Contact } from "@/lib/contacts"
import { sayBirthday } from "@/lib/format"
import type { MailRow } from "@/lib/mail"
import { useClient } from "@/state"

const pill = "rounded-full px-3.5"

function Choices({ values, labels, pick, icon: Icon, name }: { values: string[]; labels: Record<string, string>; pick: (value: string) => void; icon?: LucideIcon; name?: string }) {
  return values.map(value => (
    <DropdownMenuItem key={value} aria-label={[name, value].filter(Boolean).join(" ")} onSelect={() => pick(value)}>
      {Icon && <Icon />}
      <span className="min-w-0 flex-1 truncate tabular">{value}</span>
      {labels[value] && <span className="pl-3 text-small text-muted-foreground">{labels[value]}</span>}
    </DropdownMenuItem>
  ))
}

/** Presses straight through when there is one way to reach them, and asks which when there are several. */
function Reach({ label, icon: Icon, primary, values, labels, pick, children }: { label: string; icon: LucideIcon; primary?: boolean; values: string[]; labels: Record<string, string>; pick: (value: string) => void; children?: ReactNode }) {
  const variant = primary ? "default" : "pill"
  if (values.length === 1 && !children) return <Button variant={variant} className={pill} onClick={() => pick(values[0])}><Icon />{label}</Button>
  return (
    <div className="flex items-center gap-1">
      {values.length === 1 && <Button variant={variant} className={pill} onClick={() => pick(values[0])}><Icon />{label}</Button>}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          {values.length === 1 ? <Button variant="ghost" size="icon-sm" aria-label={`More ways to ${label.toLowerCase()}`} className="rounded-full"><ChevronDown /></Button>
            : <Button variant={variant} className={pill}><Icon />{label}<ChevronDown className="-mr-1 size-3.5 opacity-60" /></Button>}
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-auto min-w-56 max-w-80">
          {values.length > 1 && <Choices values={values} labels={labels} pick={pick} />}
          {children}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}

/** The addresses with the ones their newest mail used first. */
export function byUse(emails: string[], rows: MailRow[]) {
  const used = [...rows].sort((a, b) => b.at - a.at).flatMap(row => row.people.filter(p => !p.you).map(p => emailKey(p.email)))
  const rank = (address: string) => { const at = used.indexOf(emailKey(address)); return at < 0 ? Infinity : at }
  return [...emails].sort((a, b) => { const x = rank(a), y = rank(b); return x === y ? 0 : x - y })
}

export function ContactActions({ person, mail, chat }: { person: Contact; mail: MailRow[]; chat: ChatMessage[] }) {
  const client = useClient()
  const phones = person.phones.filter(dialable)
  const emails = person.emails.filter(emailable)
  const last = chat[0]?.handle
  const same = (value: string) => Boolean(last) && (last!.includes("@") ? emailKey(value) === emailKey(last!) : phoneKey(value) === phoneKey(last!))
  const texted = [...phones, ...emails].find(same)
  const several = phones.length > 1
  return (
    <div className="flex flex-wrap items-center gap-2">
      {emails.length > 0 && <Reach label="Email" icon={Mail} primary values={byUse(emails, mail)} labels={person.labels} pick={to => emailPerson(client, to)} />}
      {(texted || phones.length > 0) && <Reach label="Message" icon={MessageCircle} values={texted ? [texted] : phones} labels={person.labels} pick={to => messagePerson(client, to)} />}
      {phones.length > 0 && (
        <Reach label="Call" icon={Phone} values={phones} labels={person.labels} pick={to => callPerson(client, to)}>
          {several && <DropdownMenuSeparator />}
          {several && <DropdownMenuLabel>FaceTime Audio</DropdownMenuLabel>}
          {several ? <Choices name="FaceTime Audio" values={phones} labels={person.labels} pick={to => callPerson(client, to, "facetime-audio")} />
            : <DropdownMenuItem onSelect={() => callPerson(client, phones[0], "facetime-audio")}><Phone />FaceTime Audio</DropdownMenuItem>}
          {several && <DropdownMenuLabel>FaceTime</DropdownMenuLabel>}
          {several ? <Choices name="FaceTime" values={phones} labels={person.labels} pick={to => callPerson(client, to, "facetime")} />
            : <DropdownMenuItem onSelect={() => callPerson(client, phones[0], "facetime")}><Video />FaceTime</DropdownMenuItem>}
        </Reach>
      )}
    </div>
  )
}

function CopyButton({ value }: { value: string }) {
  const [copied, setCopied] = useState(false)
  const copy = () => navigator.clipboard?.writeText(value).then(() => {
    setCopied(true)
    setTimeout(() => setCopied(false), 1200)
  }, () => {})
  return <Button size="icon-xs" variant="ghost" aria-label={copied ? "Copied" : `Copy ${value}`} onClick={copy} className="shrink-0 rounded-full text-muted-foreground opacity-0 transition-opacity group-hover/field:opacity-100 focus-visible:opacity-100">{copied ? <Check /> : <Copy />}</Button>
}

/** Every address and number, each one a press away from a mail or a call, and who else has it when it is on another card. */
export function ContactFields({ person, handles, openPerson }: { person: Contact; handles: [string, string][]; openPerson: (id: string) => void }) {
  const client = useClient()
  const rows = [
    ...person.phones.map(value => ({ value, kind: "Phone", key: phoneKey(value), press: dialable(value) ? () => callPerson(client, value) : undefined, verb: "Call" })),
    ...person.emails.map(value => ({ value, kind: "Email", key: emailKey(value), press: emailable(value) ? () => emailPerson(client, value) : undefined, verb: "Email" })),
    ...handles.map(([kind, value]) => ({ value, kind, key: "", press: undefined, verb: "" })),
    ...[["Birthday", sayBirthday(person.saved?.birthday)], ["Address", person.saved?.address], ["Notes", person.saved?.notes]].flatMap(([kind, value]) => value ? [{ value, kind: kind!, key: "", press: undefined, verb: "" }] : []),
  ]
  if (!rows.length) return null
  return (
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-4">
      {rows.map(({ value, kind, key, press, verb }) => {
        const others = (person.keys.get(key) ?? (key ? person.cards : undefined))?.filter(holder => holder.id !== person.ids[0] && holder.id !== person.id) ?? []
        return (
          <div key={kind + value} className="group/field col-span-2 grid grid-cols-subgrid items-center">
            <dt className="self-start py-1.5 first-letter:uppercase text-small leading-4 text-muted-foreground">{person.labels[value] ?? kind}</dt>
            <dd className="flex min-h-7 min-w-0 items-center gap-1 text-body">
              {press ? <button type="button" dir="auto" aria-label={`${verb} ${value}`} onClick={press} className="min-w-0 rounded-md text-left wrap-anywhere tabular outline-none select-text hover:text-blue focus-visible:ring-2 focus-visible:ring-ring/60">{value}</button>
                : <span dir="auto" className="min-w-0 py-1 wrap-anywhere whitespace-pre-line select-text">{value}</span>}
              <CopyButton value={value} />
              {others.slice(0, 2).map(holder => <Button key={holder.id} size="xs" variant="ghost" className="min-w-0 shrink rounded-full text-muted-foreground" onClick={() => openPerson(holder.id)}><Users /><span className="truncate">{holder.name}</span></Button>)}
            </dd>
          </div>
        )
      })}
    </dl>
  )
}
