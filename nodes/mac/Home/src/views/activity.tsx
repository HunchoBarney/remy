import { useState } from "react"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { Skeleton } from "@/components/ui/skeleton"
import { ActivityRow, Empty } from "@/components/cards"
import { dayLabel } from "@/lib/format"
import { useRemyState } from "@/state"
import { useUndo } from "./home"
import { LogRow, useLogMotion } from "@/vendor/boardui/agent-log"

export function Activity() {
  const { activity, loaded } = useRemyState()
  const [filter, setFilter] = useState("all")
  const undo = useUndo()
  const reduce = useLogMotion()
  const items = filter === "undo" ? activity.filter((a) => a.undoable && !a.undone) : activity
  const days = [...new Set(items.map((a) => dayLabel(a.at)))]
  return (
    <div className="mx-auto w-full max-w-[680px] px-8 pt-2 pb-10">
      <div className="flex items-center justify-between">
        <p className="text-[13px] text-muted-foreground">Everything Remy did, with proof where it could check. Undo works for its own changes.</p>
        <ToggleGroup type="single" value={filter} onValueChange={(v) => v && setFilter(v)} variant="outline" size="sm">
          <ToggleGroupItem value="all" className="px-3 text-[12px]">All</ToggleGroupItem>
          <ToggleGroupItem value="undo" className="px-3 text-[12px]">Can undo</ToggleGroupItem>
        </ToggleGroup>
      </div>
      <div className="mt-6">
        {!loaded.node ? (
          <div className="space-y-1.5">{[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-10 rounded-lg" />)}</div>
        ) : items.length === 0 ? (
          <Empty>{filter === "undo" ? "Nothing to undo." : "No activity yet. What Remy does shows up here, with Undo where it can."}</Empty>
        ) : (
          days.map((day) => (
            <section key={day} className="mb-5" aria-label={day}>
              <h2 className="mb-1 px-2 text-[11.5px] font-semibold text-muted-foreground">{day}</h2>
              <ul className="ml-1">{items.filter((a) => dayLabel(a.at) === day).map((a, i, list) => <LogRow key={a.id} first={i === 0} last={i === list.length - 1} reduce={reduce}><ActivityRow item={a} onUndo={undo} /></LogRow>)}</ul>
            </section>
          ))
        )}
      </div>
    </div>
  )
}
