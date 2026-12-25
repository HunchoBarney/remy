import { useEffect, useMemo, type ReactNode } from "react"
import { PersonAvatar } from "@/components/person"
import { All, Group, Row } from "@/components/row"
import type { Aside } from "@/bridge/mail"
import { clock } from "@/lib/clock"
import { useKnown } from "@/lib/known"
import type { MailRow } from "@/lib/mail"
import { inShort, needsHim } from "@/lib/mail-needs"
import { mailKey } from "@/lib/mail-rows"
import { evidence, when, who } from "@/lib/mail-words"
import { AsidePart, useAsides } from "./asides"
import { useDesk, useMail } from "./use-mail"

const SHOWN = 5, FEW = 3

/** Beside the list while nothing is open: what Remy or somebody else has for him, and the drafts he left, with what needs him where the list doesn't have it on top. Drafts are read after the list, so they come last and push nothing down. */
export function Overview() {
  const desk = useDesk()
  const known = useKnown()
  const named = (row: MailRow) => ({ ...row, people: row.people.map(known) })
  const list = useMail((state) => state.list)
  const mailbox = useMail((state) => state.mailbox)
  const shut = useMail((state) => state.aside)
  const threads = useMail((state) => state.revision)
  const asides = useAsides()
  const now = clock()
  const { all, words } = useMemo(() => ({ all: desk.needs(), words: needsHim(desk.waiting(), clock(), desk.fallback()) }), [desk, list, mailbox, threads])
  const drafts = desk.drafts()
  const read = list.rows.length > 0
  useEffect(() => { if (read) desk.readDrafts() }, [desk, read, mailbox])

  const above = !shut && (list.needs !== undefined || list.sorted === "reply")
  const waiting = new Set(all.map(mailKey))
  const said = inShort({ ...words, people: words.people.map(named), dated: words.dated.map(named) }, now)
  const conversation = (row: MailRow, draft?: true) => {
    const { text, face } = who(named(row))
    const mark = evidence(row, now)
    return <Row key={mailKey(row)} lead={<PersonAvatar person={{ name: face.name || face.email }} />} title={row.subject || "(No subject)"} about={<span className="block truncate">{[text, row.snippet].filter(Boolean).join(" · ")}</span>}
      end={mark && mark.waits === undefined ? <span className={mark.soon ? "font-medium text-coral" : undefined}>{mark.text[0].toUpperCase() + mark.text.slice(1)}</span> : when(row.at, now)} onPress={() => desk.go(row, draft)} />
  }
  const every = (count: number, shown: number, onClick: () => void): ReactNode => count > shown && <All onClick={onClick}>All {count}</All>
  const part = (aside: Aside, entries = asides[aside]) => shut !== aside && <AsidePart aside={aside} entries={entries.slice(0, FEW)} action={every(entries.length, FEW, () => desk.beside(aside))} />

  if (!all.length && !drafts.rows.length && !Object.values(asides).some((entries) => entries.length)) return list.loading || list.sorted === "reply" || list.error || list.errors.length ? null : <p className="pt-[22vh] text-center text-muted-foreground">Nothing needs you</p>
  return (
    <div className="mx-auto w-full max-w-[620px] space-y-5 px-3 pt-1 pb-8">
      {said && <p className="px-3.5 text-lead font-medium text-pretty">{said}</p>}
      {!above && all.length > 0 && <Group title="Needs you" action={every(all.length, SHOWN, () => desk.open({ label: "INBOX" }, mailbox, "reply"))}>{all.slice(0, SHOWN).map((row) => conversation(row))}</Group>}
      {part("remy", asides.remy.filter(({ row }) => !row || !waiting.has(mailKey(row))))}
      {part("owed")}
      {part("outlook")}
      {drafts.rows.length > 0 && <Group title="Drafts" action={(drafts.more || drafts.rows.length > FEW) && <All onClick={() => desk.open({ label: "DRAFT" }, mailbox)}>All{!drafts.more && " " + drafts.rows.length}</All>}>{drafts.rows.slice(0, FEW).map((row) => conversation(row, true))}</Group>}
    </div>
  )
}
