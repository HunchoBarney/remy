import { useId, useImperativeHandle, useMemo, useRef, useState, type ReactNode, type Ref } from "react"
import { X } from "lucide-react"
import { PersonAvatar } from "@/components/person"
import { useDirectory } from "@/components/contact-search"
import { isAddress, readAddresses, sameAddress } from "@/lib/mail-compose"
import { type Known, matchPeople, mailPeople } from "@/lib/mail-people"
import { cn } from "@/lib/utils"
import { useMail } from "./use-mail"

/** Takes in what is still being typed. False when it isn't an address: he is put back on it. */
export interface Settles { settle(): boolean }

/** One line of addresses, completed from his contacts and from who he's written with. With `without`, the addresses go to a list of the caller's instead of staying in the line. */
export function Recipients({ ref, label, value, onChange, text: typed = "", onText, keepQuery, autoFocus, without, children }: { ref?: Ref<Settles>; label: string; value: string[]; onChange: (value: string[], known: Map<string, Known>) => void; text?: string; onText: (text?: string) => void; keepQuery?: boolean; autoFocus?: boolean; without?: string[]; children?: ReactNode }) {
  const rows = useMail((_, desk) => desk.recipientRows)
  const { people } = useDirectory()
  const accounts = useMail((state) => state.accounts)
  const [on, setOn] = useState(false)
  const [choice, setChoice] = useState<{ email: string; auto?: true }>()
  const [search, setSearch] = useState("")
  const restored = useRef(keepQuery && isAddress(typed))
  const text = search || typed
  const field = useRef<HTMLInputElement>(null)
  const id = useId()
  const known = useMemo(() => mailPeople(people, rows, (accounts ?? []).flatMap((account) => account.address ?? [])), [people, rows, accounts])
  const matches = (on || choice) && text.trim() ? matchPeople(known, text, without ?? value) : []
  const at = choice && (!choice.auto || matches.length === 1) ? matches.findIndex((person) => sameAddress(person.email, choice.email)) : -1
  if (choice && at < 0) setChoice(undefined)
  const found = on ? matches : []
  const choose = at < 0 && (!!search || !isAddress(text))
  const update = (rest: string, emails?: string[]) => {
    restored.current = false
    const added = emails?.filter((email, i) => !value.some((one) => sameAddress(one, email)) && emails.findIndex((one) => sameAddress(one, email)) === i)
    if (added?.length) onChange([...value, ...added], known)
    setSearch("")
    onText(rest || undefined)
    setChoice(undefined)
  }
  const take = (person: Known) => update("", [person.email])
  const edit = (next: string, pasted?: string[]) => {
    const { found, rest } = !pasted && /[,;\n]/.test(next) ? readAddresses(next) : { found: pasted, rest: next }
    update(rest, found)
    if (!rest.trim() || isAddress(rest)) return
    const options = matchPeople(known, rest, [...(without ?? value), ...(found ?? [])])
    if (options.length === 1) setChoice({ email: options[0].email, auto: true })
  }
  const commit = (explicit = false) => {
    if (search || (restored.current && !explicit)) return false
    const { found, rest } = readAddresses(text)
    if (found.length) update(rest, found)
    return !rest
  }
  useImperativeHandle(ref, () => ({ settle: () => { const all = commit(); if (!all) field.current?.focus(); return all } }))
  return (
    <div className={cn("relative flex min-h-8 items-start gap-2 py-1", without && "min-h-[28px] rounded-lg border border-input px-2.5 py-0.5 focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/50 dark:bg-input/30")} onMouseDown={(e) => { if (e.target === e.currentTarget) { e.preventDefault(); field.current?.focus() } }}>
      <label htmlFor={id} className={without ? "sr-only" : "w-9 shrink-0 pt-[3px] text-small text-muted-foreground"}>{label}</label>
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
        {value.map((email) => (
          <span key={email} title={email} className={cn("flex h-6 max-w-full items-center gap-1 rounded-full bg-foreground/[0.07] pr-1 pl-2.5 text-small/[16px]", !isAddress(email) && "text-destructive")}>
            <span className="truncate">{email}</span>
            <button type="button" tabIndex={-1} aria-label={"Remove " + email} onClick={() => onChange(value.filter((one) => one !== email), known)} className="grid size-4 place-items-center rounded-full text-muted-foreground hover:bg-foreground/10 hover:text-foreground"><X className="size-2.5" /></button>
          </span>
        ))}
        <input ref={field} id={id} value={text} placeholder={without && label} autoFocus={autoFocus} autoComplete="off" spellCheck={false} role="combobox" aria-expanded={found.length > 0} aria-controls={id + "-list"} aria-activedescendant={found[at] ? `${id}-${at}` : undefined}
          className={cn("h-6 min-w-24 flex-1 bg-transparent text-body outline-none placeholder:text-muted-foreground", without && "h-[22px]")}
          onFocus={() => setOn(true)}
          onBlur={() => { commit(); setOn(false) }}
          onChange={(e) => edit(e.target.value)}
          onPaste={(e) => { const { found, rest } = readAddresses(e.clipboardData.getData("text")); if (found.length) { e.preventDefault(); edit(rest, found) } }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return
            if (found.length && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
              e.preventDefault()
              const down = e.key === "ArrowDown"
              const next = at < 0 ? (down ? 0 : found.length - 1) : (at + (down ? 1 : -1) + found.length) % found.length
              if (!search && isAddress(text)) {
                setSearch(text)
                if (!keepQuery) onText()
              }
              setChoice({ email: found[next].email })
            } else if ((e.key === "Enter" && !e.metaKey) || (e.key === "Tab" && text.trim())) {
              if (found[at]) { e.preventDefault(); take(found[at]) }
              else if (!search && isAddress(text)) { e.preventDefault(); commit(true) }
              else if ((found.length || search) && e.key === "Enter") e.preventDefault()
            } else if (e.key === "Backspace" && !text && value.length) onChange(value.slice(0, -1), known)
            else if (e.key === "Escape" && (found.length || search)) { e.stopPropagation(); e.preventDefault(); edit("") }
          }} />
      </div>
      {on && search && !found.length && <span role="status" className="text-small text-muted-foreground">Edit or clear this address</span>}
      {children}
      {found.length > 0 && (
        <ul id={id + "-list"} role="listbox" className={cn("absolute top-full left-10 z-30 w-[min(320px,calc(100%-2.5rem))] rounded-xl bg-popover p-1 shadow-lg ring-1 ring-foreground/10", without && "left-0 w-full")}>
          {choose && <li role="presentation" className="px-2 py-1 text-small text-muted-foreground">Choose an address</li>}
          {found.map((person, i) => (
            <li key={person.email} id={`${id}-${i}`} role="option" aria-selected={i === at} onMouseDown={(e) => { e.preventDefault(); take(person) }} className={cn("flex items-center gap-2 rounded-lg px-2 py-1.5 hover:bg-accent", i === at && "bg-accent")}>
              <PersonAvatar person={{ name: person.name || person.email }} size="sm" />
              <span className="min-w-0 [overflow-wrap:anywhere]"><span className="block leading-4">{person.name || person.email}</span>{person.name && <span className="block text-small text-muted-foreground">{person.email}</span>}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
