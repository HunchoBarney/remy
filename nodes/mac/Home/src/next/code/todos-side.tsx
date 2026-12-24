import { CalendarDays, Check } from "lucide-react"
import { declined } from "@/lib/calendar-adapt"
import { openDetail } from "@/lib/detail"
import { ago, clock as timeOf, dayLabel } from "@/lib/format"
import { useRemyState } from "@/state"
import type { Issue } from "@/work/model"
import { useMinute } from "../bits"
import { FeedLine, Line, Part } from "../lines"
import { issuePlace, type Route } from "../route"

/** Beside his to-dos: what else he owes, what others owe him, and what the day leaves room for. */
export function TodosSide({ done, route }: { done: Issue[]; route: Route }) {
  const { feed, calendar } = useRemyState()
  const now = useMinute()
  const promised = feed.filter((f) => f.kind === "promised")
  const waiting = feed.filter((f) => f.kind === "waiting")
  const today = (calendar?.events ?? []).filter((e) => !e.all_day && !declined(e) && e.end > now && dayLabel(e.start, now) === "Today").sort((a, b) => a.start - b.start)
  return (
    <aside aria-label="Beside your to-dos" className="hidden w-[270px] shrink-0 overflow-y-auto pr-5 pb-8 pl-2 @[720px]/issues:block @[920px]/issues:w-[320px] [&>section:first-child]:mt-1">
      <Part title="You promised" max={5}>{promised.map((f) => <FeedLine key={f.id} item={f} now={now} who />)}</Part>
      <Part title="Waiting on others" max={5}>{waiting.map((f) => <FeedLine key={f.id} item={f} now={now} who />)}</Part>
      <Part title="Left today" max={5}>{today.map((e) => <Line key={e.id} lead={<CalendarDays className="size-4 text-muted-foreground" />} title={e.title} note={e.place} end={timeOf(e.start)} onClick={() => openDetail({ kind: "event", id: e.id })} />)}</Part>
      <Part title="Done" max={5}>{done.map((i) => <Line key={i.id} lead={<Check className="size-4 text-muted-foreground" />} title={i.title} end={ago(i.at, now)} onClick={() => route.go(issuePlace(i))} />)}</Part>
    </aside>
  )
}
