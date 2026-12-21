import { lazy, Suspense } from "react"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { ActivityRow, Empty } from "@/components/cards"
import { InlineError } from "@/components/inline-error"
import { doneRows } from "@/lib/did"
import { dayLabel } from "@/lib/format"
import { useClient, useRemyState } from "@/state"
import { useUndo } from "./home"
import { LogRow, useLogMotion } from "@/vendor/boardui/agent-log"

const DidRow = lazy(() => import("@/components/did").then((module) => ({ default: module.DidRow })))
const loadingRows = <div className="space-y-1.5">{[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-10 rounded-lg" />)}</div>

export function Activity() {
  const client = useClient()
  const { activity, did, loaded, connection, features, errors } = useRemyState()
  const undo = useUndo()
  const reduce = useLogMotion()
  const rows = doneRows(did, activity)
  const days = [...new Set(rows.map((row) => dayLabel(row.at)))]
  const ready = features.includes("did.get") ? did !== null : loaded.activity
  return (
    <div className="mx-auto w-full max-w-[680px] px-8 pt-2 pb-10">
      <div className="mt-2">
        {rows.length === 0 && connection === "offline" && !ready ? (
          <Empty>Offline</Empty>
        ) : rows.length === 0 && !ready && !errors["load-did"] ? (
          loadingRows
        ) : rows.length === 0 ? (
          !errors["load-did"] && <Empty>No activity yet</Empty>
        ) : (
          <Suspense fallback={loadingRows}>{days.map((day) => (
            <section key={day} className="mb-5" aria-label={day}>
              <h2 className="mb-1 px-2 text-[11.5px] font-semibold text-muted-foreground">{day}</h2>
              <ul className="ml-1">{rows.filter((row) => dayLabel(row.at) === day).map((row, i, list) => <LogRow key={row.id} first={i === 0} last={i === list.length - 1} reduce={reduce}>{"did" in row ? <DidRow did={row.did} /> : <ActivityRow item={row.item} onUndo={undo} />}</LogRow>)}</ul>
            </section>
          ))}</Suspense>
        )}
        <InlineError message={errors["load-did"]} onRetry={() => client.loadDid()} />
        {did?.more && <Button size="xs" variant="ghost" className="rounded-full text-muted-foreground" onClick={() => client.loadDid(true)}>Show earlier</Button>}
        <InlineError message={errors["earlier-did"]} onRetry={() => client.loadDid(true)} />
      </div>
    </div>
  )
}
