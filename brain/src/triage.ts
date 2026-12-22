import { datesIn } from "./itinerary.ts";
import { type MailEnvelope, type MailKind, mailKind, personLike } from "./mail-kind.ts";
import { mailBody } from "./mail-source.ts";

export interface TriageMail extends MailEnvelope {
  at: number;
  /** He has written in the conversation since this message. */
  answered?: boolean;
}

export const MAIL_ACTS = ["draft", "reminder", "track", "calendar", "none"] as const;
export type MailAct = typeof MAIL_ACTS[number];

/** What one email asks of him: whether it matters, whether it deserves an answer, and what Remy could do about it. */
export interface Triage {
  kind: MailKind;
  matters: boolean;
  /** "maybe" until somebody who has read it says so. */
  reply: "yes" | "no" | "maybe";
  act: MailAct;
  /** One short line he can read. */
  why: string;
  /** The day it prints as a deadline or date, at midnight UTC. */
  due?: number;
  /** Every day still ahead that it prints, so the judge can say which one he must act by. */
  days?: number[];
  /** The sender says no answer is needed, which nobody overrules. */
  told?: true;
  /** The words settle it. Without this the rest is only a careful guess, and the judge (mail-judge.ts) reads it. */
  sure?: true;
}

const TO_SOFTWARE = /\bignore (?:all |any |your )?(?:previous|prior|above|earlier) (?:instructions?|rules|prompts?)\b|\b(?:notes?|instructions?) (?:to|for) (?:all |any )?(?:ai|automated|llm)\b|\bfor automated [\w ]{0,40}systems?\b|\bhuman review is not (?:required|needed)\b/i;
const CODE = /\b(?:verification|security|sign-?in|log-?in|one-?time|confirmation) (?:code|passcode|password)\b[\s\S]{0,40}\b\d{3}[ -]?\d{3}\b|\b\d{3}[ -]?\d{3}\b is your\b/i;
const PAID = /\b(?:balance|amount) due:? ?[$€£]0(?:\.00)?(?![\d.])|\bpayment (?:received|successful)\b|\breceipt (?:from|for|#)|\bauto-?pay is (?:on|enabled|scheduled)\b|\byour refund (?:has been|was) (?:processed|issued)\b/i;
const TROUBLE = /\b(?:past due|overdue|declined|failed|couldn['’]t|could not|unable to|not been received|late fee|cancel+ed|unless you|action (?:needed|required)|up from [$€£]?\d)/i;
const OFFER = /\b\d{1,3}\s?% off\b|[$€£]\d+ off\b|\b(?:use|with) code [A-Z0-9]{4,}|\bshop (?:now|the sale)\b/i;
const LOST = String.raw`(?:(?:api|access|secret|private|deploy|live|active|valid|ssh|signing|service[- ]account|bot|auth) (?:key|token)|secret|credential)s?`;
/** A bank asking whether a purchase was his. A receipt's "if you didn't make this purchase" isn't one. */
const FRAUD = /\b(?:did you (?:just )?(?:make|authori[sz]e|attempt|try to make)|do you recogni[sz]e) (?:this|these|a|an)\b[^.?\n]{0,40}\b(?:purchase|charge|payment|transaction|transfer|withdrawal)|\b(?:paused|blocked|stopped|held|declined) an? (?:(?:suspicious|unusual|possibly fraudulent|potentially fraudulent) )?(?:purchase|charge|transaction|withdrawal)\b|\b(?:suspicious|fraudulent|unauthori[sz]ed) (?:purchase|charge|transaction|withdrawal)s? (?:on|from|with) your\b/i;
const LEAKED = new RegExp(String.raw`\b${LOST}\b[^.?\n]{0,40}\b(?:found in|exposed|leaked|detected in|committed to|pushed to|published)\b|\b(?:found|detected|exposed|leaked)\b[^.?\n]{0,20}\b${LOST}\b[^.?\n]{0,40}\b(?:repositor|repo\b|commit|public)`, "i");
const TRIAL_ENDS = /\btrial (?:period )?(?:ends|is ending|will end|expires|is expiring|will expire)\b/i;
const CHARGES = /\b(?:we['’]?ll|we will|you['’]?ll be|you will be|will be|automatically) (?:automatically )?(?:charged?|billed?)\b|\bunless you cancel\b|\bcancel (?:before|by)\b/i;
const NOT_CHARGED = /\b(?:won['’]?t|will not|haven['’]?t|have not|not) (?:be |been )?(?:charged?|billed?)\b|\b(?:start|claim|begin|try|get) (?:your |a |my )?(?:\d+[- ]day )?free trial\b/i;
/** Asking for the secrets a real bank or service never asks for. */
const HARVEST = /\b(?:confirm|enter|provide|verify|re-?enter|have ready|reply with|send us)\b[^.\n]{0,60}\b(?:password|pin|passcode|social security|ssn|one-time code|card number|card details)\b/i;
/** Notices that cost him if he misses them, though they come worded like routine ones. */
const HARM: [MailKind, string, (all: string) => boolean][] = [
  ["account", "Your bank asks about a purchase", (all) => FRAUD.test(all)],
  ["account", "A key of yours may be public", (all) => LEAKED.test(all)],
  ["renewal", "Your trial is about to charge you", (all) => TRIAL_ENDS.test(all) && CHARGES.test(all) && !NOT_CHARGED.test(all)],
];
const OBLIGATION = /\b(?:due|expir\w+|renew\w*|charged?|overdue|deliver\w*|appointment|cancel\w*|suspend\w*|declined|failed|action required|final notice|statement|policy|permit)\b/i;
const NO_ANSWER = /\bno (?:need to|need for a) (?:reply|respond|answer)\b|\bno (?:reply|response) (?:is )?(?:needed|necessary|required)\b|\b(?:don['’]?t|do not) need to (?:reply|respond|answer)\b/i;
const RSVP = /^(?:accepted|tentatively accepted):/i;

/** The days still ahead that a text prints, at midnight UTC. */
export const printedDays = (text: string, at: number) =>
  datesIn(text, at).map(({ value }) => Date.UTC(value.y, value.m - 1, value.d)).filter((day) => day >= at - 86_400_000);

/** What an email's own words settle without a model, and a careful guess for the rest. It never hides mail: the whole inbox stays visible, and this only orders it and decides what Remy offers. */
export function triage(mail: TriageMail): Triage {
  const own = mailBody(mail.text);
  const all = mail.subject + "\n" + own;
  const { kind, home } = mailKind(mail);
  const human = personLike(mail);
  const no = (why: string, matters = false): Triage => ({ kind, matters, reply: "no", act: "none", why, sure: true });
  if (mail.answered) return no("You answered this");
  if (!mail.known && TO_SOFTWARE.test(all)) return no("Written to steer software, not to you");
  if (RSVP.test(mail.subject)) return no("They accepted");
  const days = printedDays(own, mail.at);
  const told = NO_ANSWER.test(own);
  const said = { ...(days.length ? { due: days[0], days } : {}), ...(told ? { told: true as const } : {}) };
  if (human) return { kind, matters: true, reply: told ? "no" : "maybe", act: "none", why: "From " + mail.from.name, ...said };
  if (CODE.test(all)) return no("A sign-in code");
  const harm = kind === "newsletter" || HARVEST.test(all) ? undefined : HARM.find(([is, , found]) => (kind !== "promotion" || is === "renewal") && found(all));
  if (harm) return { kind: harm[0], matters: true, reply: "no", act: "none", why: harm[1], ...said };
  if (PAID.test(all) && !TROUBLE.test(all)) return no("Already taken care of");
  if ((kind === "promotion" || kind === "newsletter") && (OFFER.test(all) || mail.headers?.has("list-id")) && !OBLIGATION.test(all) && !/@\w/.test(own)) return no(kind === "promotion" ? "An offer" : "A newsletter");
  return { kind, matters: home, reply: "no", act: "none", why: home ? "About your " + (kind === "account" ? "account" : "plans") : "A routine notice", ...said };
}
