import type { BillingAction } from "./types"

/** Whether an address for a billing page is one Remy or Stripe serves. */
export function billingUrl(action: BillingAction, url: string): boolean {
  try {
    const target = new URL(url)
    if (target.protocol !== "https:" || target.port || target.username || target.password) return false
    if (action === "site") return target.pathname === "/billing" && !target.search && /^#[A-Za-z0-9_-]{43}$/.test(target.hash)
    return target.hostname === (action === "checkout" ? "checkout.stripe.com" : "billing.stripe.com")
  } catch { return false }
}
