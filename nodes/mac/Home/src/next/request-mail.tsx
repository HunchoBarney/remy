import { useEffect } from "react"
import { ChevronRight } from "lucide-react"
import { useDirectory } from "@/components/contact-search"
import { openInGmail } from "@/components/mail/open-link"
import { Textarea } from "@/components/ui/textarea"
import { hasMail } from "@/lib/contact-mail"
import { emailKey } from "@/lib/contacts"
import { openMail } from "@/lib/mail"
import { useRemyState } from "@/state"
import { wordsOf, type Request } from "@/work/model"
import { useStore } from "@/work/store"

const WHO = new Set(["To", "Also to", "Cc", "Bcc"])
const box = "rounded-lg bg-muted/60 px-2.5 py-2 text-body"

/** The addresses in a value that holds nothing else. Any other value is shown as it is, so nobody it goes to is left out. */
const addressesIn = (value: string) => /[^\s,;"[\]]/.test(value.replace(/[^\s,;"'<>[\]]+@[^\s,;"'<>[\]]+/g, "")) ? [] : value.match(/[^\s,;"'<>[\]]+@[^\s,;"'<>[\]]+/g) ?? []

/** An email that waits for his yes: who it goes to, the conversation it answers, and every word, his to change. */
export function RequestMail({ request }: { request: Request }) {
  const store = useStore()
  const state = useRemyState()
  const { people, contacts } = useDirectory()
  const macAllowed = state.settings?.contacts
  useEffect(() => contacts.openMac(macAllowed), [contacts, macAllowed])
  const { facts = [], mail, edited, closed } = request
  const about = mail?.about
  const nameOf = (address: string) => {
    const known = people.find((p) => p.emails.some((e) => emailKey(e) === emailKey(address)))?.name
    return known && !known.includes("@") ? known : mail?.names?.[emailKey(address)]
  }
  const open = about && (() => about.account && hasMail(state)
    ? openMail({ account: about.account, thread: about.id })
    : openInGmail(about.id, state.apps.find((a) => a.slug === "gmail")?.accounts?.find((a) => a.key === about.account)?.account))
  const signature = mail?.edit && facts.find((f) => f.label === "Signature")?.value
  const rows = facts.filter((f) => f.label !== mail?.edit && !(signature && f.label === "Signature") && !(about?.label && f.label === "Subject" && f.value === about.label))
  const words = wordsOf(request)
  return (
    <div className="mt-1.5 space-y-1.5">
      <dl className={box + " grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1"}>
        {rows.map((f, i) => {
          const who = WHO.has(f.label) ? addressesIn(f.value) : []
          return (
            <div key={i} className="contents">
              <dt className="text-muted-foreground">{f.label}</dt>
              <dd className="max-h-48 overflow-y-auto whitespace-pre-wrap wrap-anywhere">{who.length ? who.map((address, n) => { const name = nameOf(address); return <span key={n} className="block">{name && <><bdi>{name}</bdi> </>}<bdi dir="ltr" className={name && "text-muted-foreground"}>{address}</bdi></span> }) : f.value}</dd>
            </div>
          )
        })}
        {about && <div className="contents"><dt className="text-muted-foreground">{rows.some((f) => f.label === "Subject") ? "Conversation" : "Subject"}</dt><dd className="min-w-0"><button type="button" onClick={open} className="flex max-w-full items-center gap-1 rounded text-left outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/50"><span className="min-w-0 wrap-anywhere">{about.label || "Open conversation"}</span><ChevronRight aria-hidden className="size-3.5 shrink-0 text-faint" /></button></dd></div>}
      </dl>
      {words !== undefined && (closed
        ? <p className={box + " max-h-[50vh] overflow-y-auto whitespace-pre-wrap wrap-anywhere"}>{edited}</p>
        : <Textarea aria-label="Message" value={edited ?? words} onChange={(e) => store.edit(request, e.target.value)} className="max-h-[50vh] min-h-16 resize-none text-body!" />)}
      {signature && !closed && <p className="px-2.5 text-body whitespace-pre-wrap wrap-anywhere text-faint">{signature}</p>}
    </div>
  )
}
