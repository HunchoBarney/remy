import { usePhone } from "@/hooks/use-phone"
import { onCard, phoneNeeds } from "@/lib/phone"
import { clock } from "@/lib/clock"
import { inboxItems } from "@/lib/inbox"
import { useRemyState } from "@/state"
import { isTask } from "@/work/from-core"
import { closed, type Issue } from "@/work/model"
import { useWork } from "@/work/store"
import { useClockAt } from "@/hooks/use-minute"

/** What waits for him where calls have their own cards: the rest of the requests, whether a call has something there, and how many of those need his yes or an answer. */
export function useNeeds() {
  const { requests } = useWork()
  const { on, phone, dismissed } = usePhone()
  if (!on) return { requests, calls: false, waiting: 0 }
  const now = clock()
  const needs = phoneNeeds(phone, dismissed, now)
  const waiting = needs.calls.filter((c) => c.state === "asking" || (c.state === "live" && c.questions?.some((q) => q.answer === undefined && q.expires_at > now)))
  return { requests: requests.filter((r) => !onCard(phone, r.thread)), calls: needs.calls.length + needs.requests.length > 0, waiting: waiting.length + needs.requests.length }
}

/** Whether he asked to be told of this by now, and hasn't said done or later. */
const rings = (issue: Issue, now: number) => !isTask(issue) && !closed(issue) && issue.remind_at !== undefined && issue.remind_at <= now

/** Everything that waits for him. The one number for it, on Home's icon, in its left column and in its heading. */
export function useNeedsCount() {
  const { issues } = useWork()
  const { requests, waiting } = useNeeds()
  const now = useClockAt(issues.map((i) => i.remind_at))
  return requests.filter((r) => !r.closed).length + waiting + issues.filter((i) => rings(i, now)).length + inboxItems(useRemyState(), true).needs
}
