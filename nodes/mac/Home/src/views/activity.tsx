import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { ActivityRow, Empty } from "@/components/cards"
import { DidRow } from "@/components/did"
import { InlineError } from "@/components/inline-error"
import { doneRows, keepsNone } from "@/lib/did"
import { dayLabel } from "@/lib/format"
import { useClient, useRemyState } from "@/state"
import { LogRow, useLogMotion } from "@/vendor/boardui/agent-log"
import { useUndo } from "./home"

/** Everything Remy and its bots did, by day, as far back as he looks. With a brain that keeps no record, what this Mac heard since it opened. */
export function Activity() {
  const client = useClient()
  const { activity, did, loaded, connection, features, errors } = useRemyState()
  const undo = useUndo()
  const reduce = useLogMotion()
  const rows = doneRows(did, activity, features)
  const ready = keepsNone(features) ? loaded.activity : did !== null
  const days = [...new Set(rows.map((row) => dayLabel(row.at)))]
  return (
    <div className="mx-auto w-full max-w-[680px] px-8 pt-2 pb-10">
      <div className="mt-2">
        {rows.length === 0 && (ready ? <Empty>No activity yet</Empty>
          : connection === "offline" ? <Empty>Offline</Empty>
          : !errors["load-did"] && <div className="space-y-1.5">{[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-10 rounded-lg" />)}</div>)}
        {days.map((day) => (
          <section key={day} className="mb-5" aria-label={day}>
            <h2 className="mb-1 px-2 text-small font-semibold text-muted-foreground">{day}</h2>
            <ul className="ml-1">{rows.filter((row) => dayLabel(row.at) === day).map((row, i, list) => <LogRow key={row.id} first={i === 0} last={i === list.length - 1} reduce={reduce}>{"did" in row ? <DidRow did={row.did} /> : <ActivityRow item={row.item} onUndo={(item) => void undo(item)} />}</LogRow>)}</ul>
          </section>
        ))}
        <InlineError message={errors["load-did"]} onRetry={() => client.loadDid()} />
        {did?.more && <Button size="xs" variant="ghost" className="rounded-full text-muted-foreground" onClick={() => client.loadDid(true)}>Show earlier</Button>}
        <InlineError message={errors["earlier-did"]} onRetry={() => client.loadDid(true)} />
      </div>
    </div>
  )
}
