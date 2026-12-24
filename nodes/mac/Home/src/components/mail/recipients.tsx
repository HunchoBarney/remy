import { useId, useImperativeHandle, useMemo, useRef, useState, type ReactNode, type Ref } from "react"
import { X } from "lucide-react"
import { PersonAvatar } from "@/components/person"
import { useDirectory } from "@/components/contact-search"
import { isAddress, readAddresses, sameAddress } from "@/lib/mail-compose"
import { type Known, matchPeople, mailPeople } from "@/lib/mail-people"
import { cn } from "@/lib/utils"
import { useDesk, useMail } from "./use-mail"

/** Takes in what is still being typed. False when it isn't an address: he is put back on it. */
export interface Settles { settle(): boolean }

/** One line of addresses, completed from his contacts and from who he's written with. */
export function Recipients({ ref, label, value, onChange, text = "", onText, autoFocus, children }: { ref?: Ref<Settles>; label: string; value: string[]; onChange: (value: string[]) => void; text?: string; onText: (text?: string) => void; autoFocus?: boolean; children?: ReactNode }) {
  const desk = useDesk()
  const { people } = useDirectory()
  const accounts = useMail((state) => state.accounts)
  const [on, setOn] = useState(false)
  const [at, setAt] = useState(0)
  const field = useRef<HTMLInputElement>(null)
  const id = useId()
  const known = useMemo(() => mailPeople(people, desk.all(), (accounts ?? []).flatMap((account) => account.address ?? [])), [people, desk, accounts, on])
  const found = on && text.trim() ? matchPeople(known, text, value) : []
  const nameOf = (email: string) => known.get(email.toLowerCase())?.name || email
  const add = (emails: string[], rest = "") => {
    onChange([...value, ...emails.filter((email, i) => !value.some((one) => sameAddress(one, email)) && emails.findIndex((one) => sameAddress(one, email)) === i)])
    onText(rest || undefined)
    setAt(0)
  }
  const take = (person: Known) => add([person.email])
  const commit = () => { const { found, rest } = readAddresses(text); if (found.length) add(found, rest); return !rest }
  useImperativeHandle(ref, () => ({ settle: () => { const all = commit(); if (!all) field.current?.focus(); return all } }))
  return (
    <div className="relative flex min-h-8 items-start gap-2 py-1" onMouseDown={(e) => { if (e.target === e.currentTarget) { e.preventDefault(); field.current?.focus() } }}>
      <label htmlFor={id} className="w-8 shrink-0 pt-[3px] text-small text-muted-foreground">{label}</label>
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
        {value.map((email) => (
          <span key={email} title={email} className={cn("flex h-6 max-w-full items-center gap-1 rounded-full bg-foreground/[0.07] pr-1 pl-2.5 text-[12px]/[16px]", !isAddress(email) && "text-destructive")}>
            <span className="truncate">{nameOf(email)}</span>
            <button type="button" tabIndex={-1} aria-label={"Remove " + nameOf(email)} onClick={() => onChange(value.filter((one) => one !== email))} className="grid size-4 place-items-center rounded-full text-muted-foreground hover:bg-foreground/10 hover:text-foreground"><X className="size-2.5" /></button>
          </span>
        ))}
        <input ref={field} id={id} value={text} autoFocus={autoFocus} autoComplete="off" spellCheck={false} role="combobox" aria-expanded={found.length > 0} aria-controls={id + "-list"} aria-activedescendant={found.length ? `${id}-${at}` : undefined}
          className="h-6 min-w-24 flex-1 bg-transparent text-body outline-none"
          onFocus={() => setOn(true)}
          onBlur={() => { commit(); setOn(false) }}
          onChange={(e) => { const next = e.target.value; setAt(0); if (/[,;\n]/.test(next)) { const { found, rest } = readAddresses(next); add(found, rest) } else onText(next || undefined) }}
          onPaste={(e) => { const { found, rest } = readAddresses(e.clipboardData.getData("text")); if (found.length) { e.preventDefault(); add(found, rest) } }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return
            if (found.length && (e.key === "ArrowDown" || e.key === "ArrowUp")) { e.preventDefault(); setAt((at + (e.key === "ArrowDown" ? 1 : found.length - 1)) % found.length) }
            else if ((e.key === "Enter" && !e.metaKey) || (e.key === "Tab" && text.trim())) {
              if (found[at]) { e.preventDefault(); take(found[at]) }
              else if (isAddress(text)) { e.preventDefault(); commit() }
            } else if (e.key === "Backspace" && !text) onChange(value.slice(0, -1))
            else if (e.key === "Escape" && found.length) { e.stopPropagation(); e.preventDefault(); onText() }
          }} />
      </div>
      {children}
      {found.length > 0 && (
        <ul id={id + "-list"} role="listbox" className="absolute top-full left-10 z-30 w-[min(320px,calc(100%-2.5rem))] rounded-xl bg-popover p-1 shadow-lg ring-1 ring-foreground/10">
          {found.map((person, i) => (
            <li key={person.email} id={`${id}-${i}`} role="option" aria-selected={i === at} onMouseDown={(e) => { e.preventDefault(); take(person) }} onMouseMove={() => setAt(i)} className={cn("flex items-center gap-2 rounded-lg px-2 py-1.5", i === at && "bg-accent")}>
              <PersonAvatar person={{ name: person.name || person.email }} size="sm" />
              <span className="min-w-0"><span className="block truncate leading-4">{person.name || person.email}</span>{person.name && <span className="block truncate text-meta text-muted-foreground">{person.email}</span>}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
