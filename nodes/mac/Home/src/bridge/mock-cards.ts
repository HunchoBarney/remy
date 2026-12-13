import type { Suggestion } from "./types"
import cards from "./mock-cards.json"

/** Typed cards exactly as the brain builds them from synthetic travel, ticket, appointment, bill and renewal emails (brain/test/fixtures/travel-mail.ts). */
export function mockCardOffers(at: number): Suggestion[] {
  const order = ["gmail.travel", "gmail.event", "gmail.appointment", "gmail.bill", "gmail.renewal"]
  return (cards as unknown as Suggestion[])
    .map((s) => ({ ...s, at, id: s.id.replace(/^gmail\.next:/, "mail-preview-card-") }))
    .sort((a, b) => order.indexOf(a.rule!.id) - order.indexOf(b.rule!.id))
}
