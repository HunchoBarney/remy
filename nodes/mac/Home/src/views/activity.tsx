import { Skeleton } from "@/components/ui/skeleton"
import { ActivityRow, Empty } from "@/components/cards"
import { dayLabel } from "@/lib/format"
import { useRemyState } from "@/state"
import { useUndo } from "./home"
import { LogRow, useLogMotion } from "@/vendor/boardui/agent-log"

export function Activity() {
  const { activity, loaded, connection } = useRemyState()
  const undo = useUndo()
  const reduce = useLogMotion()
  const days = [...new Set(activity.map((a) => dayLabel(a.at)))]
  return (
    <div className="mx-auto w-full max-w-[680px] px-8 pt-2 pb-10">
      <div className="mt-2">
        {activity.length === 0 && connection === "offline" && !loaded.activity ? (
          <Empty>Offline</Empty>
        ) : !loaded.activity ? (
          <div className="space-y-1.5">{[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-10 rounded-lg" />)}</div>
        ) : activity.length === 0 ? (
          <Empty>No activity yet</Empty>
        ) : (
          days.map((day) => (
            <section key={day} className="mb-5" aria-label={day}>
              <h2 className="mb-1 px-2 text-[11.5px] font-semibold text-muted-foreground">{day}</h2>
              <ul className="ml-1">{activity.filter((a) => dayLabel(a.at) === day).map((a, i, list) => <LogRow key={a.id} first={i === 0} last={i === list.length - 1} reduce={reduce}><ActivityRow item={a} onUndo={undo} /></LogRow>)}</ul>
            </section>
          ))
        )}
      </div>
    </div>
  )
}
