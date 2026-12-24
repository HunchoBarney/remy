import { useEffect, useMemo, useState, type ReactNode } from "react"
import { ConfirmCard, ShowMore } from "@/components/cards"
import { PersonAvatar } from "@/components/person"
import { clock } from "@/lib/clock"
import { morphId, openDetail, type Detail } from "@/lib/detail"
import { useKnown } from "@/lib/known"
import type { MailOut, MailRow } from "@/lib/mail"
import { conversationOf, mailInbox } from "@/lib/mail-inbox"
import { inShort, needsHim } from "@/lib/mail-needs"
import { mailKey } from "@/lib/mail-rows"
import { evidence, when, who } from "@/lib/mail-words"
import { cn } from "@/lib/utils"
import { useRemyState } from "@/state"
import { StuckActions, whyStuck } from "./stuck"
import { useDesk, useMail } from "./use-mail"

const SHOWN = 5, FEW = 3

function Line({ name, title, text, side, warm, detail, onOpen, onPoint }: { name: string; title: string; text: string; side?: string; warm?: boolean; detail?: NonNullable<Detail>; onOpen?: () => void; onPoint?: () => void }) {
  return (
    <li>
      <button type="button" data-morph={detail && morphId(detail)} onClick={onOpen ?? (() => { if (detail) openDetail(detail) })} onPointerEnter={onPoint} className="flex w-full items-center gap-3 rounded-xl px-3 py-1.5 text-left outline-none hover:bg-foreground/[0.04] focus-visible:ring-2 focus-visible:ring-ring/50">
        <PersonAvatar person={{ name }} />
        <span className="min-w-0 flex-1">
          <span dir="auto" className="block truncate font-medium">{title}</span>
          <span dir="auto" className="block truncate text-small text-muted-foreground">{text}</span>
        </span>
        {side && <span className={cn("shrink-0 text-[12px]/[16px] tabular", warm ? "text-coral" : "text-muted-foreground")}>{side}</span>}
      </button>
    </li>
  )
}

function Unsent({ out }: { out: MailOut }) {
  return (
    <li className="flex gap-3 px-3 py-1.5">
      <PersonAvatar person={{ name: out.to[0] ?? "" }} />
      <div className="min-w-0 flex-1">
        <p dir="auto" className="truncate font-medium">{out.subject || "(No subject)"}</p>
        <p className="truncate text-small text-muted-foreground">To {out.to.join(", ")}</p>
        <p className="truncate text-small text-coral" title={whyStuck(out)}>{whyStuck(out)}</p>
        <div className="-ml-2 pt-0.5"><StuckActions out={out} /></div>
      </div>
    </li>
  )
}

function Part({ title, limit, children, onAll }: { title: string; limit: number; children: ReactNode[]; onAll?: () => void }) {
  const [all, setAll] = useState(false)
  if (!children.length) return null
  return (
    <section aria-label={title}>
      <h3 className="px-3 pb-1 text-meta font-medium text-muted-foreground">{title}</h3>
      <ul>{all ? children : children.slice(0, limit)}</ul>
      <ShowMore className="ml-1.5" hidden={children.length - limit} open={all} onToggle={onAll ?? (() => setAll(!all))} />
    </section>
  )
}

const said = (...parts: (string | undefined)[]) => parts.filter(Boolean).join(" · ")

/** Beside the list while nothing is open: what's waiting on him, what Remy or somebody else has for him, and the drafts he left. Drafts are read after the list, so they come last and push nothing down. */
export function Overview() {
  const desk = useDesk()
  const home = useRemyState()
  const known = useKnown()
  const named = (row: MailRow) => ({ ...row, people: row.people.map(known) })
  const list = useMail((state) => state.list)
  const mailbox = useMail((state) => state.mailbox)
  const threads = useMail((state) => state.revision)
  const stuck = useMail((state) => state.outbox).filter((out) => (out.state === "failed" || out.state === "unsure") && (!mailbox || out.account === mailbox))
  const now = clock()
  const needs = useMemo(() => needsHim(desk.waiting(), clock(), desk.fallback()), [desk, list, mailbox, threads])
  const drafts = desk.drafts()
  const read = list.rows.length > 0
  useEffect(() => { if (read) desk.readDrafts() }, [desk, read, mailbox])

  const mail = mailInbox(home)
  const here = (item: { connection_key?: string }) => !mailbox || !item.connection_key || item.connection_key === mailbox
  const shown = new Set(needs.all.map(mailKey))
  const offers = mail.offers.filter(here).map((offer) => ({ offer, row: conversationOf(desk, offer) })).filter(({ row }) => !row || !shown.has(mailKey(row)))
  const words = inShort({ ...needs, people: needs.people.map(named), dated: needs.dated.map(named) }, now)

  const conversation = (row: MailRow, draft?: true) => {
    const { text, face } = who(named(row))
    const mark = evidence(row, now)
    return <Line key={mailKey(row)} name={face.name || face.email} title={row.subject || "(No subject)"} text={said(text, row.snippet)} side={mark && mark.waits === undefined ? mark.text : when(row.at, now)} warm={mark?.soon} onOpen={() => desk.go(row, draft)} onPoint={() => desk.prefetch(row)} />
  }

  const quiet = !stuck.length && !needs.all.length && !drafts.rows.length && !mail.confirms.length && !offers.length && !mail.others.length && !mail.owed.length
  if (quiet) return list.loading || list.error || list.errors.length ? null : <p className="pt-[22vh] text-center text-muted-foreground">Nothing needs you</p>
  return (
    <div className="mx-auto w-full max-w-[620px] space-y-5 px-3 pt-1 pb-8">
      {words && <p className="px-3 text-[17px] leading-[24px] font-medium text-pretty">{words}</p>}
      {mail.confirms.length > 0 && <div className="space-y-2 px-3">{mail.confirms.map((confirm) => <ConfirmCard key={confirm.id} confirm={confirm} />)}</div>}
      <Part title="Needs you" limit={SHOWN + stuck.length}>{[...stuck.map((out) => <Unsent key={out.key} out={out} />), ...needs.all.map((row) => conversation(row))]}</Part>
      <Part title="From Remy" limit={FEW}>{offers.map(({ offer, row }) => {
        const from = known(offer.source?.find((one) => !one.from.you)?.from)?.name
        return <Line key={offer.id} name={from ?? "Remy"} title={offer.title} text={said(from, offer.detail)} detail={{ kind: "suggestion", id: offer.id }} onOpen={row && (() => desk.go(row))} />
      })}</Part>
      <Part title="No reply yet" limit={FEW}>{mail.owed.filter(here).map((item) => {
        const row = conversationOf(desk, item), from = known(item.from)?.name
        return <Line key={item.id} name={from ?? item.title} title={item.title} text={said(from, item.snippet)} side={when(item.at, now)} detail={{ kind: "feed", id: item.id }} onOpen={row && (() => desk.go(row))} />
      })}</Part>
      <Part title="Outlook" limit={FEW}>{mail.others.map((item) => <Line key={item.id} name={known(item.from)?.name ?? item.title} title={item.title} text={said(known(item.from)?.name, item.ask ?? item.snippet)} side={when(item.at, now)} detail={{ kind: "feed", id: item.id }} />)}</Part>
      <Part title="Drafts" limit={FEW} onAll={drafts.more ? () => desk.open({ label: "DRAFT" }, mailbox) : undefined}>{drafts.rows.map((row) => conversation(row, true))}</Part>
    </div>
  )
}
