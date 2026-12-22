import { usePhone } from "@/hooks/use-phone"
import { onCard, phoneNeeds } from "@/lib/phone"
import { clock } from "@/lib/clock"
import { useWork } from "@/work/store"

/** What waits for him where calls have their own cards: the rest of the requests, and whether a call has something there. */
export function useNeeds() {
  const { requests } = useWork()
  const { on, phone, dismissed } = usePhone()
  if (!on) return { requests, calls: false }
  const needs = phoneNeeds(phone, dismissed, clock())
  return { requests: requests.filter((r) => !onCard(phone, r.thread)), calls: needs.calls.length + needs.requests.length > 0 }
}
