import { isMailRule, MAIL_RULES } from "./mail-actions.ts";
import { CALENDAR_CONNECT_RULE, type Suggestion } from "./suggest.ts";

/** A Mac that turns an important new offer into a notification and, when it may, one spoken line (docs/node-protocol.md). */
export const OFFER_ALERTS_CAPABILITY = "offers.alert";
export type AlertKind = "trip" | "bill" | "invite";

const BILL_SOON_MS = 48 * 60 * 60 * 1000;

/**
 * Whether a new offer is worth reaching him outside Home, and why: a trip, a bill due within 48 hours, or an
 * invitation he hasn't answered. `deadline` is the due time the rule found, never a guess from when the offer expires.
 */
export function alertKind(suggestion: Suggestion, now: number, deadline?: number): AlertKind | undefined {
  if (suggestion.rule.id === "calendar.rsvp" || suggestion.rule.id === CALENDAR_CONNECT_RULE.id) return "invite";
  if (!isMailRule(suggestion.rule.id)) return;
  if (suggestion.mail_rank === 1) return suggestion.rule.id === MAIL_RULES.event.id ? undefined : "trip";
  if (suggestion.mail_rank === 2 && deadline !== undefined && deadline > now && deadline - now <= BILL_SOON_MS) return "bill";
  if (suggestion.mail_rank === 3) return "invite";
}
