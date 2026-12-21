import { useMemo, type ReactNode } from "react"
import { PersonAvatar } from "@/components/person"
import { clock } from "@/lib/clock"
import type { MailRow } from "@/lib/mail"
import { mailKey } from "@/lib/mail-rows"
import { evidence, when, who } from "@/lib/mail-words"
import { cn } from "@/lib/utils"
import { useDesk, useMail } from "./use-mail"

function Part({ title, rows }: { title: string; rows: MailRow[] }): ReactNode {
  const desk = useDesk()
  const now = clock()
  if (!rows.length) return null
  return (
    <section aria-label={title}>
      <h3 className="px-3 pb-1 text-meta font-medium text-muted-foreground">{title}</h3>
      <ul>
        {rows.map((row) => {
          const { text, face } = who(row)
          const mark = evidence(row, now)
          return (
            <li key={mailKey(row)}>
              <button type="button" onClick={() => desk.go(row)} onPointerEnter={() => desk.prefetch(row)} className="flex w-full items-center gap-3 rounded-xl px-3 py-2 text-left outline-none hover:bg-foreground/[0.04] focus-visible:ring-2 focus-visible:ring-ring/50">
                <PersonAvatar person={{ name: face.name || face.email }} />
                <span className="min-w-0 flex-1">
                  <span dir="auto" className="block truncate font-medium">{row.subject || "(No subject)"}</span>
                  <span dir="auto" className="block truncate text-small text-muted-foreground">{text} · {row.snippet}</span>
                </span>
                <span className={cn("shrink-0 text-small", mark?.soon ? "text-coral" : "text-muted-foreground")}>{mark && mark.text !== "to answer" ? mark.text : when(row.at, now)}</span>
              </button>
            </li>
          )
        })}
      </ul>
    </section>
  )
}

/** Beside the list while nothing is open: what's waiting on him, then what's due, then what's new. */
export function Overview() {
  const desk = useDesk()
  const list = useMail((state) => state.list)
  const mailbox = useMail((state) => state.mailbox)
  const rows = useMemo(() => desk.inbox(), [desk, list, mailbox])
  const used = new Set<string>()
  const take = (want: (row: MailRow) => boolean, limit: number) => rows.filter((row) => !used.has(mailKey(row)) && want(row)).slice(0, limit).map((row) => { used.add(mailKey(row)); return row })
  const today = new Date(clock()).setHours(0, 0, 0, 0)
  const answer = take((row) => row.sort?.reply === "yes", 5)
  const due = take((row) => (row.sort?.due ?? 0) >= today, 4).sort((a, b) => a.sort!.due! - b.sort!.due!)
  const fresh = take((row) => row.unread, 4)
  return (
    <div className="mx-auto w-full max-w-[620px] space-y-5 px-3 pt-1 pb-8">
      <Part title="To answer" rows={answer} />
      <Part title="Due" rows={due} />
      <Part title="Unread" rows={fresh} />
    </div>
  )
}
