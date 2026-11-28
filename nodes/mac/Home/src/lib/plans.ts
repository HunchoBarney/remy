import type { BillingStatus, PlanId, PlanUsage } from "@/bridge/types"

type Plan = { id: PlanId; name: string; price: number; liveMinutes: number; agents: number; size?: number }

/** Every plan as Home names it. Pending: prices, Live minutes, agents and sizes aren't final until the owner signs them off. size is how Pro and Max are sold, as about that many times Remy. */
export const TRIAL: Plan & { days: number } = { id: "trial", name: "Remy trial", price: 0, liveMinutes: 90, agents: 4, days: 7 }
export const PLANS: Plan[] = [
  { id: "standard", name: "Remy", price: 30, liveMinutes: 200, agents: 4 },
  { id: "pro", name: "Remy Pro", price: 100, liveMinutes: 700, agents: 6, size: 4 },
  { id: "max", name: "Remy Max", price: 200, liveMinutes: 1200, agents: 8, size: 8 },
]
export const REMY_ANNUAL_PRICE = 300

/** More for this month once a plan is used up: bought again as often as needed, never automatic. Pending. */
export const TOP_UP = { price: 10, budgetCents: 500, liveMinutes: 30 }

/** Where Upgrade and Add more go. The beta has no billing, so they ask through feedback; point this at checkout later. */
export const UPGRADE: { via: "feedback" } | { via: "url"; url: string } = { via: "feedback" }

export const planOf = (id: string) => (id === TRIAL.id ? TRIAL : PLANS.find((p) => p.id === id))
export const planName = (id: string) => planOf(id)?.name ?? `Remy ${id.charAt(0).toUpperCase()}${id.slice(1)}`

const share = (used: number, limit: number) => (limit > 0 && Number.isFinite(used) ? (used / limit) * 100 : 0)

/** The one percentage a person sees: whichever limit is closest, the month's budget or Live minutes. 100 only once a limit is reached. */
export function planPercent(usage: PlanUsage) {
  const live = usage.live ? share(usage.live.seconds, usage.live.limit) : 0
  const budget = Number.isFinite(usage.percent) ? usage.percent : share(usage.budget.cents, usage.budget.limit)
  const reached = isPaused(usage) || (usage.live !== undefined && usage.live.limit > 0 && usage.live.seconds >= usage.live.limit)
  if (reached) return 100
  return Math.min(99, Math.max(0, Math.floor(Math.max(budget, live))))
}

/** The month's budget is used up, so big jobs wait for the renewal. */
export const isPaused = (usage: PlanUsage) => usage.budget.limit > 0 && usage.budget.cents >= usage.budget.limit

/** When the month renews: the next UTC month's start, as the brain counts it. */
export function resetsAt(month: string) {
  const [year, m] = month.split("-").map(Number)
  return Date.UTC(year, m, 1)
}

/** The renewal day as the brain means it, a UTC date, so Pacific evenings don't read a day early. */
export const renewsOn = (at: number) => new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" }).format(at)

export function accessUntil(billing: BillingStatus | null) {
  if (!billing?.cancel_at_period_end || billing.state === "free") return null
  const end = billing.state === "trial" ? billing.trial_end : billing.paid_through
  const at = end ? Date.parse(end) : NaN
  return Number.isFinite(at) ? renewsOn(at) : null
}

/** Whole days left in a trial, counting a part day as one. */
export function daysLeft(endsAt: number, now: number) {
  const days = Math.max(0, Math.ceil((endsAt - now) / 86_400_000))
  return days === 1 ? "1 day left" : `${days} days left`
}
