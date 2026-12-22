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
const ODD = "(?:suspicious|unusual|(?:possibly |potentially )?fraudulent)";
const BOUGHT = "(?:purchase|charge|payment|transaction|transfer|withdrawal)";
const FRAUD = new RegExp(String.raw`\b(?:did you (?:just )?(?:make|authori[sz]e|attempt|try to make)|do you recogni[sz]e) (?:this|these|a|an)\b[^\n]{0,40}\b${BOUGHT}|\bwe(?:['’]ve| have)? (?:just )?(?:paused|blocked|stopped|held|declined) (?:an?|some) (?:${ODD} )?${BOUGHT}s?\b|\bwe(?:['’]ve| have)? (?:just )?(?:noticed|detected|flagged|spotted) (?:an?|some) ${ODD} ${BOUGHT}s?\b|\b(?:an?|some) (?:${ODD} )?${BOUGHT}s?\b[^\n]{0,60}\b(?:was|were|has been|have been|is) (?:just )?(?:paused|blocked|stopped|held|flagged|on hold)\b`, "i");
const LEAKED = new RegExp(String.raw`\b${LOST}\b[^\n]{0,40}\b(?:found in|exposed|leaked|detected in|committed to|pushed to|published)\b|\b(?:found|detected|exposed|leaked)\b[^\n]{0,20}\b${LOST}\b[^\n]{0,40}\b(?:repositor|repo\b|commit|public)`, "i");
const TRIAL_ENDS = /\byour (?:[\w'’.-]+ ){0,5}trial (?:period )?(?:ends|is ending|will end|expires|is expiring|will expire)\b/i;
const CHARGES = /\b(?:we['’]?ll|we will|you['’]?ll be|you will be|will be|automatically) (?:automatically )?(?:(?:charged?|billed?|renew(?:ed|s)?)\b|convert(?:ed|s)?\b(?![^\n]{0,40}\bfree\b)(?=[^\n]{0,60}(?:\bpaid\b|\bsubscription\b|\bmembership\b|[$€£]\d)))|\bunless you cancel\b|(?<!\bno need to )\bcancel (?:before|by)\b/i;
const NOT_CHARGED = /\b(?:won['’]?t|will not|haven['’]?t|have not|not) (?:be |been )?(?:charged?|billed?)\b|\b(?:start|claim|begin|try|get) (?:your |a |my )?(?:\d+[- ]day )?free trial\b|\b(?:get|enjoy|try|claim) [^\n]{0,30}\bfree\b|\bfree for \d+\b|\bonly if\b|\b(?:if|when|once) you (?:(?:choose|decide|want) to )?(?:upgrade|subscribe|continue|keep|switch)\b|\bno (?:payment method|card)\b/i;
/** Words before a claim that make it a condition, a denial or advice: "if you notice a suspicious charge", "no keys were found", "how to keep keys from being exposed". */
const HEDGED = /\b(?:if|when|once|after|whenever|no|not|never|without|how|why|avoid|prevent\w*|protect\w*|keep|stop|tips?)\b/i;
const DENIED = /\b(?:not|never|no longer)\b|n['’]t\b/i;
const DIGEST = /\b(?:digest|newsletter|roundup|recap|tips)\b|\b(?:weekly|monthly) (?:update|report|summary|news|security)\b/i;
/** Asking for what a real bank or service never asks for. */
const HARVEST = /\b(?:confirm|enter|provide|verify|re-?enter|have ready|reply|respond|send|text|share|give|tell|submit)\b[^\n]{0,60}\b(?:password|pin|passcode|pass code|social security|ssn|(?:one[- ]time|verification|security|confirmation|sign-?in|login|access) (?:code|number)|otp|cvv|cvc|card (?:number|details)|account number)\b/i;

/** Whether an email says `claim` as a fact: some sentence matches it with nothing before or inside the match that takes it back. */
const states = (sentences: string[], claim: RegExp) => sentences.some((one) => {
  const found = claim.exec(one);
  return found !== null && !HEDGED.test(one.slice(0, found.index)) && !DENIED.test(found[0]) && !/: ?0\b/.test(one);
});

/** Whether a sentence says he will be charged, not that he won't: "it won't automatically renew". */
const charges = (one: string) => {
  const found = CHARGES.exec(one);
  return found !== null && !/(?:\b(?:not|never|nothing|no longer)|n['’]t)(?: \w+){0,2} ?$/i.test(one.slice(0, found.index));
};

/** Notices that cost him if he misses them, though they come worded like routine ones. */
function harm(subject: string, own: string, kind: MailKind): Pick<Triage, "kind" | "why"> | undefined {
  if (kind === "newsletter" || DIGEST.test(subject)) return undefined;
  const all = subject + "\n" + own;
  const sentences = all.split(/(?<=[.!?])\s+|\n+/);
  if (sentences.some((one) => HARVEST.test(one) && !/\b(?:never|won['’]?t|will not|do(?:es)? not|don['’]?t) (?:ever )?(?:ask|request|share|give|send|enter|reply|provide)\b/i.test(one))) return undefined;
  if (states(sentences, TRIAL_ENDS) && sentences.some(charges) && !NOT_CHARGED.test(all)) return { kind: "renewal", why: "Your trial is about to charge you" };
  if (kind === "promotion") return undefined;
  if (states(sentences, FRAUD)) return { kind: "account", why: "Asks about a purchase on your card" };
  if (states(sentences, LEAKED)) return { kind: "account", why: "A key of yours may be public" };
  return undefined;
}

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
  const costly = harm(mail.subject, own, kind);
  if (costly) return { ...costly, matters: true, reply: "no", act: "none", ...said };
  if (PAID.test(all) && !TROUBLE.test(all)) return no("Already taken care of");
  if ((kind === "promotion" || kind === "newsletter") && (OFFER.test(all) || mail.headers?.has("list-id")) && !OBLIGATION.test(all) && !/@\w/.test(own)) return no(kind === "promotion" ? "An offer" : "A newsletter");
  return { kind, matters: home, reply: "no", act: "none", why: home ? "About your " + (kind === "account" ? "account" : "plans") : "A routine notice", ...said };
}
