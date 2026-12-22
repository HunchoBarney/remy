import type { ScanRead } from "./bulk.ts";
import type { MailFacts } from "./mail-facts.ts";
import type { MailKind } from "./mail-kind.ts";

export type MailProvider = "gmail" | "outlook";

export interface MailSource {
  app?: MailProvider;
  account: string;
  key: string;
  run: ScanRead;
  multi: boolean;
  allowed?: () => boolean;
}

export interface IncomingMail {
  id: string;
  app?: MailProvider;
  message?: string;
  thread: string;
  from: { name: string; handle?: string; id?: string };
  subject: string;
  text: string;
  /** The message's own text with line breaks, longer than `text`, for local readers only; never sent to a model. */
  body?: string;
  /** What the whole email says, when only its preview is in `text`. */
  facts?: MailFacts;
  at: number;
  canReply: boolean;
  /** He had written to this address when it was read. */
  known?: true;
  /** What mailKind decided it is; only mail that earns a place in Needs you becomes an IncomingMail. */
  kind?: MailKind;
  labels?: string[];
  account?: string;
  multi?: true;
  url?: string;
}

export const MAIL_DAY_MS = 86_400_000;
export const MAIL_WINDOW_DAYS = 14;
export const MAIL_HISTORY_DAYS = 180;
export const MAIL_SCAN_MS = 35_000;
/** Gmail's rate limit is counted by the minute, so a refused mail read waits longer each time, inside MAIL_SCAN_MS. */
export const MAIL_RETRY_MS: readonly number[] = [1_000, 4_000, 12_000];
export const OUTLOOK_MAIL_CAPABILITY = "mail.outlook.v1";

/** The message's own words, without the quoted thread below them, line breaks kept. */
export const mailWritten = (text: unknown) => String(text ?? "").split(/\r?\n[^\S\n]*(?:On [^\n]{1,200}wrote:|On (?=[^\n]*\d)[^\n]{1,200}\n[^\n]{0,200}wrote:|-{2,}\s*Original Message|>)/)[0].trim();
/** The same, capped for local readers. */
export const mailBody = (text: unknown) => mailWritten(text).slice(0, 8000);
export const ownMail = (text: unknown) => mailBody(text).slice(0, 2000);

export const humanMailSender = (from: { name: string; handle?: string }) =>
  !/^(no-?reply|do-?not-?reply|notifications?|notify|alerts?|mailer-daemon|bounces?|updates?|automated|bot)([+._-][^@]*)?@/i.test(from.handle ?? "")
  && !/\[bot\]$/i.test(from.handle ?? from.name);

const written = (value: string) => value.split(/\s*(?:\bOn\b[\s\S]{1,200}?\bwrote:|-{2,}\s*Original Message)/)[0].trim();

export function mailThreadCloser(value: string): boolean {
  const words = written(value);
  return /^(thanks|thank you|thx|ty|great|perfect|sounds good|ok|okay|will do|got it|cheers|appreciate it|awesome|nice)\b[\s\S]{0,40}$/i.test(words) && !words.includes("?");
}

/** A question without its mark, a request, or anything else that may still be owed something. */
const OPEN = /\?|\b(?:what|when|where|which|who|whom|whose|why|how|whether|if|can|could|would|will you|do you|did you|does|please|tell|send|share|need|want|check|ask|let me know|lmk|get back|call me|text me|waiting|wait|still|until|unless|once|after|before|not|never|no|none|nothing|yet|hope|think|maybe|wonder\w*|curious|remind|confirm|advise|arrange|provide|give|bring|make sure)\b|n['’]t\b/i;
const WHEN = String.raw`(?:(?:on|at|in|the|this|next|and|or|then|mon|tues?|wed|thu(?:rs)?|fri|sat|sun|(?:mon|tues|wednes|thurs|fri|satur|sun)day|to(?:day|night|morrow)|week(?:end)?|morning|(?:after)?noon|evening|midday|lunch(?:time)?|first|second|\d{1,2}(?::\d\d)?(?:\s?[ap]\.?m\.?|st|nd|rd|th)?)(?![a-z\d])[\s,]*)+`;
/** A yes, a day or time, or that one of them suits him, and nothing after it: "Yes, confirm the date" still asks for something. */
const ANSWER = new RegExp(String.raw`^(?:(?:yes|yep|yeah|yup|sure|of course|absolutely|definitely|agreed|confirmed|approved|done)(?=[\s.,!;:–—-]|$)[\s.,!;:–—-]*)?(?:(?:${WHEN}|(?:that|this|it|either|both)(?: (?:day|time|date|one|plan))?\s+)(?:(?:works|suits me|is (?:fine|perfect|good|great))(?: (?:for|with) me)?)?)?[.!\s]*$`, "i");
/** An answer shorter than this is whole in Gmail's preview, so a question can't be cut off it. */
const WHOLE_ANSWER = 80;

/** Whether his last word plainly ends the conversation: a thank-you, or a short answer to what they wrote. In doubt it doesn't. */
export function mailSettled(value: string, answering: boolean): boolean {
  const words = written(value);
  return !OPEN.test(words) && (mailThreadCloser(words) || (answering && words.length < WHOLE_ANSWER && ANSWER.test(words)));
}
