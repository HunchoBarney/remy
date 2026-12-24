import { useEffect } from "react"
import { Mail } from "lucide-react"
import type { MailRow } from "@/bridge/types"
import { CommandGroup, CommandItem, CommandShortcut } from "@/components/ui/command"
import { PaletteGroup } from "@/components/palette-group"
import { openDetail } from "@/lib/detail"
import { clock } from "@/lib/clock"
import { ago, dayLabel } from "@/lib/format"
import { useKnown } from "@/lib/known"
import { useClient, useRemyState } from "@/state"

const TYPING_MS = 250
const long = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric" })
const when = (at: number) => clock() - at < 86_400_000 ? ago(at) : new Date(at).getFullYear() === new Date(clock()).getFullYear() ? dayLabel(at) : long.format(at)

/** Mail matching what he typed in ⌘K: what Home already lists at once, then the rest of every Gmail as it answers. */
export function MailSearch({ query, run }: { query: string; run: (open: () => void) => void }) {
  const client = useClient()
  const { apps, connection, features, feed, mail, mailSearch, stale } = useRemyState()
  const known = useKnown()
  const q = query.trim()
  const searchable = connection === "online" && features.includes("feed.find") && apps.some((app) => app.slug === "gmail" && app.status === "connected")
  useEffect(() => {
    if (!searchable) return
    const timer = setTimeout(() => client.searchMail(q), q ? TYPING_MS : 0)
    return () => clearTimeout(timer)
  }, [client, q, searchable])
  useEffect(() => () => client.searchMail(""), [client])
  if (!q) return null

  const words = q.toLowerCase().split(/\s+/)
  const has = (...text: (string | undefined)[]) => words.every((word) => text.some((part) => part?.toLowerCase().includes(word)))
  const listed = stale.feed !== undefined ? [] : [...mail ?? [], ...feed.filter((item) => item.kind === "reply" && (item.app === "gmail" || item.app === "outlook")) as MailRow[]]
    .filter((row) => has(row.title, row.from?.name, known(row.from)?.name, row.from?.handle, row.snippet, ...(row.thread ?? []).map((message) => message.text)))
  const found = mailSearch?.query === q ? mailSearch.rows ?? [] : []
  const rows = [...listed, ...found].filter((row, i, all) => all.findIndex(({ id }) => id === row.id) === i)
  const searching = searchable && (mailSearch?.query !== q || !mailSearch.rows)
  const status = searching ? "Searching Gmail…" : mailSearch?.failed ? "Couldn’t search Gmail" : undefined
  return (<>
    <PaletteGroup heading="Mail" items={rows}>
      {(row) => (
        <CommandItem key={row.id} value={`mail:${row.id}`} keywords={[row.title]} onSelect={() => run(() => {
          client.keepFound(row)
          openDetail({ kind: "feed", id: row.id })
        })}>
          <Mail /><span className="truncate">{row.title}</span>
          <CommandShortcut className="max-w-[45%] shrink-0 truncate pl-3 tracking-normal">{known(row.from)?.name} · {when(row.at)}</CommandShortcut>
        </CommandItem>
      )}
    </PaletteGroup>
    {status && (
      <CommandGroup heading={rows.length ? undefined : "Mail"}>
        <CommandItem value="mail status" keywords={[status]} disabled><Mail /><span className="text-muted-foreground" role="status">{status}</span></CommandItem>
      </CommandGroup>
    )}
  </>)
}
