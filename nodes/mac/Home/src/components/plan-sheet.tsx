import { useEffect, useEffectEvent, useId, useRef, useState } from "react"
import { motion } from "motion/react"
import { AnimatePresence } from "@/components/in-place"
import { Check } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { DetailCard } from "@/components/detail-card"
import { InlineError } from "@/components/inline-error"
import type { BillingAction, PlanId } from "@/bridge/types"
import { morphId, openDetail } from "@/lib/detail"
import { PLANS, REMY_ANNUAL_PRICE, TOP_UP, TRIAL, UPGRADE, accessUntil, planPercent, renewsOn, resetsAt } from "@/lib/plans"
import { cn } from "@/lib/utils"
import { easeOut, useClient, useRemyState } from "@/state"

const swap = { duration: 0.2, ease: easeOut }
const blurIn = { initial: { opacity: 0, filter: "blur(2px)" }, animate: { opacity: 1, filter: "blur(0px)" }, exit: { opacity: 0, filter: "blur(2px)" }, transition: swap }

type Ask = PlanId | "topup" | "annual" | "portal" | "site"

function usePlanActions(open: boolean, paused: boolean, { features, errors, sent }: ReturnType<typeof useRemyState>) {
  const client = useClient()
  const testBilling = features.includes("billing.test")
  const [view, setView] = useState<"landing" | "plans">(paused ? "landing" : "plans")
  const [sending, setSending] = useState<Ask | null>(null)
  const [asked, setAsked] = useState<Ask | null>(null)
  const since = useRef(0)
  const target = `plan-${useId()}`

  useEffect(() => {
    if (!open) return
    setView(paused ? "landing" : "plans")
    setAsked(null)
    setSending(null)
    client.clearError(target)
  }, [open, paused, client, target])

  const sentAt = sent[target]
  const sendError = errors[target]
  useEffect(() => {
    if (!sending) return
    if ((sentAt ?? 0) > since.current) {
      if (!testBilling || sending === "topup") setAsked(sending)
      setSending(null)
    } else if (sendError) {
      setSending(null)
    }
  }, [sending, sentAt, sendError, testBilling])

  const request = (ask: Ask, text: string) => {
    if (sending) return
    if (UPGRADE.via === "url") return client.send({ type: "open", target: `${UPGRADE.url}${UPGRADE.url.includes("?") ? "&" : "?"}${ask === "topup" ? "topup=1" : `plan=${ask}`}` })
    since.current = Date.now() - 1
    setSending(ask)
    client.send({ type: "feedback.send", text }, target)
  }

  const openBilling = (action: BillingAction, ask: Ask) => {
    if (sending) return
    since.current = Date.now() - 1
    setSending(ask)
    if (action === "checkout") {
      const plan = ask === "pro" || ask === "max" ? ask : "remy"
      client.send({ type: "billing.open", action, plan, interval: ask === "annual" ? "year" : "month" }, target)
    } else client.send({ type: "billing.open", action }, target)
  }

  return { view, setView, sending, asked, request, openBilling, testBilling, sendError, clearError: () => client.clearError(target) }
}

/** What the plan is doing about it. Change plan opens the plans; a used-up month opens its soft landing first, with more for this month or a bigger plan. */
export function PlanSheet({ paused, container, open }: { paused: boolean; container: HTMLElement | null; open: boolean }) {
  const state = useRemyState()
  const { usage, billing, features, planEvent } = state
  const { view, setView, sending, asked, request, openBilling, testBilling, sendError, clearError } = usePlanActions(open, paused, state)
  const subscribed = billing && billing.state !== "free"
  const endsOn = accessUntil(billing)
  const current = PLANS.findIndex((p) => p.id === usage?.plan)
  const top = current === PLANS.length - 1
  const trial = usage?.plan === TRIAL.id
  const renews = planEvent?.kind === "paused" ? planEvent.resets_at : usage ? resetsAt(usage.month) : null

  const title = billing?.state === "past_due" ? "Update your payment method" : !paused ? "Plans" :
    trial || !renews ? "Answers still work. Big jobs wait for a plan." : <>Answers still work. Big jobs wait until <span className="tabular">{renewsOn(renews)}</span>.</>

  return (
    <DetailCard
      open={open}
      onOpenChange={(o) => !o && openDetail(null)}
      container={container}
      layoutId={morphId({ kind: "plan", id: paused ? "paused" : "change" })}
      title={title}
      footer={asked ? (
        <motion.p {...blurIn} role="status" className="flex items-center gap-2 text-body">
          <Check className="size-4 text-lime-600 dark:text-lime" /> {asked === "topup" ? "We'll add it and let you know." : "We'll switch your plan and let you know."}
        </motion.p>
      ) : undefined}
    >
      <div className="@container">
        {testBilling && (
          <p className="mb-3 text-small text-muted-foreground" role="status">
            {!billing ? "Checking test billing status…" : billing.state === "past_due" ?
              "Stripe couldn't collect payment. Quick answers still work during the grace period." :
              endsOn ? `Stripe test mode. Renewal is off; access continues until ${endsOn}.` : "Stripe test mode. No real charges."}
          </p>
        )}
        <AnimatePresence mode="popLayout" initial={false}>
          {view === "landing" && billing?.state !== "past_due" ? (
            <motion.div key="landing" {...blurIn} className="flex flex-col gap-2 pt-1 @md:flex-row">
              <Button variant="primary" size="lg" className="flex-1 rounded-full" disabled={sending !== null || asked === "topup"} aria-busy={sending === "topup" || undefined} onClick={() => request("topup", `I'd like to add more this month ($${TOP_UP.price}).`)}>
                <Swap on={asked === "topup"}>{`Add more this month — $${TOP_UP.price}`}</Swap>
              </Button>
              {(!top || testBilling) && <Button size="lg" variant="outline" className="flex-1 rounded-full" onClick={() => setView("plans")}>{testBilling ? "See plans" : "Get a bigger plan"}</Button>}
            </motion.div>
          ) : (
            <motion.ul key="plans" {...blurIn} className="grid gap-2.5 @md:grid-cols-3">
              {PLANS.map((plan, i) => {
                const mine = testBilling ? Boolean(subscribed && billing.plan === (plan.id === "standard" ? "remy" : plan.id)) : i === current
                const annual = mine && billing?.interval === "year"
                const up = current < 0 || i > current
                return (
                  <li
                    key={plan.id}
                    aria-current={mine || undefined}
                    className={cn("flex min-w-0 flex-col rounded-[14px] border p-3.5", mine ? "border-foreground/20 bg-muted/50" : "bg-card")}
                  >
                    <div className="flex items-baseline justify-between gap-2">
                      <h3 className="truncate text-body font-semibold">{plan.name}</h3>
                      {mine && <span className="shrink-0 text-small font-medium text-muted-foreground">{trial ? "After trial" : "Current"}</span>}
                    </div>
                    <p className="mt-2 text-[24px] leading-[28px] font-semibold tracking-[-0.025em] tabular">${annual ? REMY_ANNUAL_PRICE : plan.price}<span className="ml-0.5 text-small font-normal tracking-normal text-muted-foreground">{annual ? "/yr" : "/mo"}</span></p>
                    {testBilling && <p className="mt-1.5 text-small text-muted-foreground">{plan.liveMinutes.toLocaleString()} Live min/month</p>}
                    {plan.size && <p className="mt-1.5 text-small text-muted-foreground">About <span className="font-medium text-foreground tabular">{plan.size}×</span> Remy</p>}
                    <div className="mt-auto flex items-center pt-4">
                      {mine ? (
                        usage && <span className="flex h-7 items-center text-small text-muted-foreground tabular">{planPercent(usage)}% used</span>
                      ) : testBilling ? (
                        billing?.state === "free" && <Button size="sm" className="w-full rounded-full" disabled={sending !== null}
                          aria-busy={sending === plan.id || undefined} onClick={() => openBilling("checkout", plan.id)}>Choose {plan.name}</Button>
                      ) : (
                        <Button
                          size="sm"
                          variant={up ? "default" : "outline"}
                          className="w-full rounded-full"
                          disabled={sending !== null || asked === plan.id}
                          aria-busy={sending === plan.id || undefined}
                          onClick={() => request(plan.id, `I'd like to ${up ? "upgrade" : "switch"} to ${plan.name}.`)}
                        >
                          <Swap on={asked === plan.id}>{up ? "Upgrade" : "Switch"}</Swap>
                        </Button>
                      )}
                    </div>
                  </li>
                )
              })}
            </motion.ul>
          )}
        </AnimatePresence>
        {testBilling && billing && (view === "plans" || billing.state === "past_due") && (
          <div className="mt-3 flex flex-wrap items-center gap-2">
            {subscribed ? (
              <Button size="sm" disabled={sending !== null} aria-busy={sending === "portal" || undefined} onClick={() => openBilling("portal", "portal")}>
                Manage subscription
              </Button>
            ) : (
              <Button size="sm" variant="outline" disabled={sending !== null} aria-busy={sending === "annual" || undefined}
                onClick={() => openBilling("checkout", "annual")}>Choose Remy — ${REMY_ANNUAL_PRICE} billed yearly</Button>
            )}
            {features.includes("billing.site") && (
              <Button size="sm" variant="ghost" disabled={sending !== null} aria-busy={sending === "site" || undefined}
                onClick={() => openBilling("site", "site")}>Open web pricing</Button>
            )}
          </div>
        )}
        <InlineError message={sendError} onDismiss={clearError} />
      </div>
    </DetailCard>
  )
}

/** A button's label turning into Requested once the ask is through. */
function Swap({ on, children }: { on: boolean; children: string }) {
  return (
    <AnimatePresence mode="popLayout" initial={false}>
      <motion.span key={on ? "on" : "off"} {...blurIn} className="flex items-center gap-1">
        {on ? <><Check /> Requested</> : children}
      </motion.span>
    </AnimatePresence>
  )
}

/** The 80% notice as one quiet toast, once per usage.notice, and the soft landing when the month is used up. */
export function PlanEvents() {
  const client = useClient()
  const { planEvent, usage } = useRemyState()
  const notify = useEffectEvent(() => {
    if (!planEvent) return
    if (planEvent.kind === "paused") return openDetail({ kind: "plan", id: "paused" })
    if (planEvent.kind === "spending") {
      const { key } = planEvent
      const on = new Date(planEvent.resets_at).toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: "UTC" })
      return void toast(planEvent.percent < 100 ? `Remy has used ${planEvent.percent}% of your spending limit for this month` : "Remy has reached your spending limit for this month", { id: "spending-notice", position: "top-center", duration: Infinity, description: `At the limit it finishes what it has started, then waits until ${on}.`, action: { label: "OK", onClick: () => client.sawSpending(key) } })
    }
    const of = usage?.plan === TRIAL.id ? "your trial" : "this month's plan"
    toast(`You've used ${usage ? planPercent(usage) : 80}% of ${of}`, { id: "plan-notice", duration: 8000, action: { label: "See plans", onClick: () => openDetail({ kind: "plan", id: "change" }) } })
  })
  useEffect(() => { notify() }, [planEvent?.at])
  return null
}
