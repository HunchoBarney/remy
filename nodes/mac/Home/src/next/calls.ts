import { usePhone } from "@/hooks/use-phone"
import { onCard, phoneNeeds } from "@/lib/phone"
import { clock } from "@/lib/clock"
import { useWork } from "@/work/store"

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
