import { useEffect, type ReactNode } from "react"
import { Group, Row, Rows } from "@/components/row"
import { PersonAvatar } from "@/components/person"
import type { Aside, MailDesk } from "@/bridge/mail"
import { clock } from "@/lib/clock"
import type { Detail } from "@/lib/detail"
import { useKnown } from "@/lib/known"
import type { MailRow } from "@/lib/mail"
import { conversationOf, mailInbox } from "@/lib/mail-inbox"
import { mailKey } from "@/lib/mail-rows"
import { when } from "@/lib/mail-words"
import { useRemyState } from "@/state"
import { useDesk, useMail } from "./use-mail"

export const ASIDES: Record<Aside, string> = { owed: "No reply yet", remy: "From Remy", outlook: "Outlook" }

interface Entry { id: string; name: string; title: string; about: string[]; at?: number; detail: NonNullable<Detail>; row?: MailRow }

/** What Mail has besides his Gmail's own lists: who owes him an answer, what Remy offers to do with an email, and mail from an app it doesn't read. */
export function useAsides(): Record<Aside, Entry[]> {
  const home = useRemyState()
  const desk = useDesk()
  const known = useKnown()
  const mailbox = useMail((state) => state.mailbox)
  useMail((state) => state.revision)
  const mail = mailInbox(home)
  const here = (item: { connection_key?: string }) => !mailbox || !item.connection_key || item.connection_key === mailbox
  const words = (...parts: (string | undefined)[]) => parts.filter((part): part is string => Boolean(part))
  return {
    owed: mail.owed.filter(here).map((item) => {
      const from = known(item.from)?.name
      return { id: item.id, name: from ?? item.title, title: item.title, about: words(from, item.snippet), at: item.at, detail: { kind: "feed", id: item.id }, row: conversationOf(desk, item) }
    }),
    remy: mail.offers.filter(here).map((offer) => {
      const from = known(offer.source?.find((one) => !one.from.you)?.from)?.name
      return { id: offer.id, name: from ?? "Remy", title: offer.title, about: words(from, offer.detail), detail: { kind: "suggestion", id: offer.id }, row: conversationOf(desk, offer) }
    }),
    outlook: mail.others.map((item) => {
      const from = known(item.from)?.name
      return { id: item.id, name: from ?? item.title, title: item.title, about: words(from, item.ask ?? item.snippet), at: item.at, detail: { kind: "feed", id: item.id } }
    }),
  }
}

const Entries = ({ desk, entries, open }: { desk: MailDesk; entries: Entry[]; open?: string }) => entries.map(({ id, name, title, about, at, detail, row }) => (
  <Row key={id} lead={<PersonAvatar person={{ name }} />} title={title} about={<span className="block truncate">{about.join(" · ")}</span>} end={at !== undefined && when(at, clock())}
    {...(row ? { onPress: () => desk.go(row) } : { detail })} className={row && open === mailKey(row) ? "bg-foreground/[0.08] dark:bg-foreground/[0.1]" : undefined} />
))

/** One of them with its first few, and the way to the rest. */
export function AsidePart({ aside, entries, action }: { aside: Aside; entries: Entry[]; action?: ReactNode }) {
  const desk = useDesk()
  return entries.length > 0 && <Group title={ASIDES[aside]} action={action}><Entries desk={desk} entries={entries} /></Group>
}

/** All of one, in the list's place. */
export function AsideList({ aside }: { aside: Aside }) {
  const desk = useDesk()
  const entries = useAsides()[aside]
  const open = useMail((state) => state.open && mailKey(state.open))
  const none = entries.length === 0
  useEffect(() => { document.querySelector<HTMLElement>("[data-mail-aside]")?.scrollTo?.(0, 0) }, [aside])
  return (
    <div data-mail-aside className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-4">
      {none ? <p role="status" className="pt-[18vh] text-center text-muted-foreground">Nothing here</p> : <Rows><Entries desk={desk} entries={entries} open={open} /></Rows>}
    </div>
  )
}
